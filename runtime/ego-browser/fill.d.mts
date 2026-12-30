export function fillHandle(
  cdp: (method: string, params: Record<string, unknown>, sessionId?: string) => Promise<any>,
  handle: { objectId: string; sessionId?: string },
  value: string, clearFirst?: boolean,
): Promise<void>;
