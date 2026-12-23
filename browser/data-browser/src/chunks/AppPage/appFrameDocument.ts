// @wc-ignore-file
/** `view-client.js`, the data API a view gets (the server embeds this file too). */
export { default as VIEW_CLIENT_SOURCE } from './viewClient.js?raw';
export {
  appFrameDocument,
  appFrameSources,
  frameCsp,
  newFrameNonce,
} from './appFrameShell';
