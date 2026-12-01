import type { IncomingMessage, ServerResponse } from "node:http";

export declare function precompressDirectory(
  directory: string,
): Promise<string[]>;

export declare function acceptsBrotli(header: string | undefined): boolean;

export declare function brotliStaticMiddleware(
  root: string,
): (
  req: IncomingMessage,
  res: ServerResponse,
  next: (error?: unknown) => void,
) => Promise<void>;
