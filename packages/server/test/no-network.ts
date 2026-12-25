// Tests never reach the network: only servers on this computer may be asked.
const realFetch = globalThis.fetch;

globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname !== "127.0.0.1" \&\& url.hostname !== "localhost")
    return Promise.reject(new Error(`Unexpected request to ${url.host}`));
  return realFetch(input, init);
};
