// Retry only idempotent account reads, never an uncertain refresh-token rotation.
export function isTemporaryAccountStatus(status: number) {
  return [408, 500, 502, 503, 504].includes(status);
}

export async function retryAccountRead(
  read: () => Promise<Response>,
  wait: () => Promise<unknown>,
  current: () => boolean
): Promise<Response> {
  const check = () => { if (!current()) throw Error("Account changed"); };
  check();
  let response: Response;
  try {
    response = await read();
  } catch (error) {
    check();
    await wait();
    check();
    return read();
  }
  check();
  if (!isTemporaryAccountStatus(response.status)) return response;
  await response.body?.cancel().catch(() => {});
  await wait();
  check();
  return read();
}
