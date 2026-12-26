import {documentOutline} from './creation-outline';

// This entry point runs only in a dedicated worker. Never send document text
// back in the response or expose internal exception details to the UI.
const scope = self as unknown as {
  onmessage: ((event: MessageEvent<{id: number; source: string}>) => void) | null;
  postMessage: (message: unknown) => void;
};

scope.onmessage = event => {
  const {id, source} = event.data;
  try {
    scope.postMessage({id, ok: true, headings: documentOutline(source)});
  } catch {
    scope.postMessage({id, ok: false});
  }
};
