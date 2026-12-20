import { Readable } from 'node:stream'
import type { ReadableStream as WebReadableStream } from 'node:stream/web'

import type { BinaryResponseBody, Dictionary, XenoIncomingRequest } from '@xeno-js/core'
import { Guards, HttpHelper } from '@xeno-js/core'
import type { FastifyReply, FastifyRequest } from 'fastify'

export class FastifyRequestMapper {
  /**
   * @description Maps a FastifyRequest to a XenoIncomingRequest.
   * @param req - The FastifyRequest to map.
   * @returns The mapped XenoIncomingRequest.
   * @throws {Error} If the request is not a Fastify
   */
  public static mapRequest(req: FastifyRequest): XenoIncomingRequest {
    const normalizedHeaders = HttpHelper.normalizeHeaders(req.headers)
    const path = (req.url ?? '/').split('?')[0]
    const abortController = new AbortController()

    ;(req.raw as { on: (event: 'aborted', listener: () => void) => void }).on('aborted', () => {
      abortController.abort()
    })

    return {
      url: req.url,
      path,
      method: req.method ?? 'GET',
      headers: new Headers(normalizedHeaders as HeadersInit),
      body: req.body,
      query: req.query as Dictionary<string>,
      signal: abortController.signal,
      socket: {
        remoteAddress: (req.socket as { remoteAddress?: string })?.remoteAddress,
        remotePort: (req.socket as { remotePort?: number })?.remotePort,
      },
    }
  }

  /**
   * @description Applies the response to the FastifyReply.
   * @param reply - The FastifyReply to apply the response to.
   * @param status - The status code of the response.
   * @param body - The body of the response.
   * @param headers - The headers of the response.
   * @param bodyFormat - The format of the response body.
   */
  public static mapResponse(
    reply: FastifyReply,
    status: number,
    body: unknown,
    headers?: Record<string, string | string[] | undefined>,
    bodyFormat?: 'binary',
  ): FastifyReply {
    reply.status(status)
    if (Guards.isDefined(headers)) {
      const cleanHeaders = { ...headers }
      delete cleanHeaders['content-length']
      if (bodyFormat === 'binary') {
        const contentTypeHeader = Object.keys(cleanHeaders).find(
          (name) => name.toLowerCase() === 'content-type',
        )
        if (Guards.isDefined(contentTypeHeader) && Array.isArray(cleanHeaders[contentTypeHeader])) {
          cleanHeaders[contentTypeHeader] = cleanHeaders[contentTypeHeader][0]
        }
      }
      reply.headers(cleanHeaders)
    }

    if (bodyFormat === 'binary') {
      const binaryBody = FastifyRequestMapper.unwrapBinaryBody(body)

      if (!Guards.isDefined(binaryBody)) {
        return reply.status(500).send({ error: 'Binary response body is missing' })
      }

      if (binaryBody instanceof Uint8Array) {
        return reply.send(
          Buffer.from(binaryBody.buffer, binaryBody.byteOffset, binaryBody.byteLength),
        )
      }

      const readable = Readable.fromWeb(binaryBody as WebReadableStream<Uint8Array>)
      return reply.send(readable)
    }

    const payload = !Guards.isDefined(body) ? { success: status >= 200 && status < 300 } : body
    return reply.send(payload)
  }

  /**
   * @description Extracts a binary body from a response or its success envelope.
   * @param body - The response body to inspect.
   * @returns The binary body, or undefined when it is missing.
   */
  public static unwrapBinaryBody(body: unknown): BinaryResponseBody | undefined {
    if (body instanceof Uint8Array || body instanceof ReadableStream) {
      return body
    }

    if (Guards.isObjectRecord(body) && Guards.isDefined(body.data)) {
      if (body.data instanceof Uint8Array || body.data instanceof ReadableStream) {
        return body.data
      }
    }

    return undefined
  }
}
