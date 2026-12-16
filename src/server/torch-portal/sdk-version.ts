// Which Torch Labs SDK kit this project is on: the one vendored in .torch/
// (refreshed with `node .torch/bin/torch-app.js update`). The JSON is bundled
// at build time, so the value follows every kit update with no second place to
// edit.
//
// It is sent with the launch-code exchange (see routes.ts) so the portal can
// tell which SDK version the app is on, and stops flagging it as behind once
// it reports the newest one. The portal accepts "browser", "node" or "go" plus
// a version; this server code is JavaScript, so it reports "node".
//
// This app signs people in with its own code in this folder, not the SDK's.
// So when an SDK update lists a SECURITY item, check this folder for the same
// flaw before shipping the new kit: reporting the new version tells the portal
// the fix is in.
import kit from "../../../.torch/version.json";

export const TORCH_SDK_REPORT = `node/${kit.sdk}`;
