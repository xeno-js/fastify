import type {
  IHttpAdapter,
  IHttpDispatcher,
  IRouteMatcher,
  NativeRouteDefinition,
  ResponseDto,
  XenoIncomingRequest,
  XenoRegistry,
} from '@xeno-js/core'
import { Guards, HttpHelper, STATUS_CODES } from '@xeno-js/core'
import type { FastifyInstance } from 'fastify'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { FastifyRequestMapper } from '../../mappers/fastify.mapper'
import { FastifyHttpFactory } from '../fastify.factory'

type TestRegistry = XenoRegistry & { test: object }

const startedServers: FastifyInstance[] = []

const createServer = async (
  getResponse: () => ResponseDto<unknown> | Promise<ResponseDto<unknown>>,
) => {
  const route: NativeRouteDefinition<TestRegistry> = {
    path: '/test',
    method: 'GET',
    handler: async <TOutput>() => (await getResponse()) as ResponseDto<TOutput>,
  }
  const routeMatcher: IRouteMatcher<TestRegistry> = {
    match: () => route,
  }
  const dispatcher: IHttpDispatcher<TestRegistry> = {
    handle: async () => {
      throw new Error('Unexpected dispatcher call')
    },
  }
  const adapter: IHttpAdapter = {
    adapt: (incoming: XenoIncomingRequest) =>
      Object.assign(new Request(`http://localhost${incoming.url}`), {
        path: incoming.path,
        query: incoming.query,
        socket: incoming.socket,
      }),
  }

  const server = new FastifyHttpFactory(routeMatcher, dispatcher, adapter).create({
    logger: false,
  })
  startedServers.push(server)
  await server.listen({ port: 0, host: '127.0.0.1' })

  const address = server.server.address()
  if (!Guards.isDefined(address) || Guards.isString(address)) {
    throw new Error('Expected Fastify to listen on a TCP port')
  }

  return `http://127.0.0.1:${address.port}`
}

afterEach(async () => {
  await Promise.all(startedServers.splice(0).map((server) => server.close()))
})

describe('FastifyHttpFactory', () => {
  it('sends binary bytes and response headers without the JSON envelope', async () => {
    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46])
    const url = await createServer(() =>
      HttpHelper.binary(bytes, 'application/pdf', 206, {
        'Content-Disposition': ['attachment; filename="document.pdf"'],
      }),
    )

    const response = await fetch(`${url}/test`)

    expect(response.status).toBe(206)
    expect(response.headers.get('content-type')).toBe('application/pdf')
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(response.headers.get('content-disposition')).toContain('attachment;')
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes)
  })

  it('streams a Web ReadableStream through Fastify', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2]))
        controller.enqueue(new Uint8Array([3, 4]))
        controller.close()
      },
    })
    const binaryResponse = HttpHelper.binary(stream, 'application/octet-stream')
    expect(FastifyRequestMapper.unwrapBinaryBody(binaryResponse.data)).toBe(stream)
    const url = await createServer(() => binaryResponse)

    const response = await fetch(`${url}/test`)

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/octet-stream')
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]))
  })

  it('terminates the response when a Web stream errors after sending bytes', async () => {
    let source: ReadableStreamDefaultController<Uint8Array> | undefined
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        source = controller
        controller.enqueue(new Uint8Array([1, 2, 3]))
      },
    })
    const url = await createServer(() => HttpHelper.binary(stream, 'application/octet-stream'))
    const response = await fetch(`${url}/test`, { signal: AbortSignal.timeout(2000) })
    const reader = response.body?.getReader()
    if (!Guards.isDefined(reader) || !Guards.isDefined(source)) {
      throw new Error('Expected a streamed response')
    }

    expect((await reader.read()).value).toEqual(new Uint8Array([1, 2, 3]))
    source.error(new Error('source failed'))
    await expect(reader.read()).rejects.toThrow()
  })

  it('cancels the source stream when the client disconnects early', async () => {
    const cancel = vi.fn()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]))
      },
      cancel,
    })
    const url = await createServer(() => HttpHelper.binary(stream, 'application/octet-stream'))
    const response = await fetch(`${url}/test`, { signal: AbortSignal.timeout(2000) })
    const reader = response.body?.getReader()
    if (!Guards.isDefined(reader)) {
      throw new Error('Expected a streamed response')
    }

    expect((await reader.read()).value).toEqual(new Uint8Array([1, 2, 3]))
    await reader.cancel()
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce())
  })

  it('keeps JSON responses serialized as before', async () => {
    const url = await createServer(() => HttpHelper.success({ id: '42' }))

    const response = await fetch(`${url}/test`)

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('application/json')
    await expect(response.json()).resolves.toEqual({
      success: true,
      data: { id: '42' },
      meta: {},
    })
  })

  it('returns the existing 500 response when the route handler throws', async () => {
    const url = await createServer(() => {
      throw new Error('route failed')
    })

    const response = await fetch(`${url}/test`)

    expect(response.status).toBe(STATUS_CODES.INTERNAL_SERVER_ERROR)
    await expect(response.json()).resolves.toEqual({ error: 'route failed' })
  })
})
