import type { BaseSendResult } from "@fastify/send";
import type { FastifyInstance } from "fastify";

declare module "fastify" {
  interface FastifyRequest {
    /** Decoded path without query parameters */
    path: string;
    /** Path to resolved route handler */
    route: string;
  }

  interface FastifyReply {
    /** Populated when serving a static file; otherwise undefined. */
    file?: BaseSendResult;
  }
}

declare const server: FastifyInstance;
export default server;
