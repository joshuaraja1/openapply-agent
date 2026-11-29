import type { Server } from "node:http";

export function makeSyntheticGateway(expectedToken: string): Server;
