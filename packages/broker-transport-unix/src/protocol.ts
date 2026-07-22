export interface JsonRpcRequest {
  id: string;
  method: string;
  params?: unknown;
}

export interface JsonRpcError {
  code: string;
  message: string;
}

export interface JsonRpcResponse {
  id: string;
  ok: boolean;
  result?: unknown;
  error?: JsonRpcError;
}
