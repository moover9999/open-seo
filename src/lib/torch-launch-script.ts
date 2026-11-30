// AUTH_MODE=torch_portal: the inline script that signs a visitor in through the
// Torch Labs portal. It is a string so the page can carry it with the
// Content-Security-Policy nonce (routes/__root.tsx), the way the app's other
// early scripts are; the policy is not loosened.
//
// - The portal's launcher sends people to `/#torch_code=...`. The script reads
//   the one-time code before the router starts, removes it from the address,
//   and posts it (with the PKCE verifier this browser kept) to /torch/session,
//   which trades it for a token and sets the session cookie. Then it reloads.
// - `__torchLogin()` is what the signed-out screen's button calls: it keeps a new
//   verifier and sends the person to the launcher with its SHA-256 challenge.
// - While a page is open it asks /torch/refresh for a fresh token every few
//   minutes, because the portal's tokens last ten minutes.
declare global {
  // `var` is how a property of globalThis is declared.
  var __torchLogin: (() => Promise<void>) | undefined;
}

export const torchLaunchScript = [
  "(function(){",
  "if(globalThis.__OPENSEO_AUTH_MODE__!=='torch_portal')return;",
  "var cfg={appKey:'open_seo'},KEY='torch_pkce:'+cfg.appKey;",
  "function b64u(buf){var s='';new Uint8Array(buf).forEach(function(b){s+=String.fromCharCode(b)});return btoa(s).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'')}",
  "function post(path,body){return fetch(path,{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify(body||{})})}",
  "globalThis.__torchLogin=async function(){",
  "var c=await(await fetch('/torch/config',{credentials:'same-origin'})).json();",
  "if(!c.launcherUrl)throw new Error('The Torch Labs launcher could not be found.');",
  "var v=b64u(crypto.getRandomValues(new Uint8Array(32)));",
  "sessionStorage.setItem(KEY,JSON.stringify({verifier:v,at:Date.now()}));",
  "var ch=b64u(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(v)));",
  "location.replace(c.launcherUrl+(c.launcherUrl.indexOf('?')<0?'?':'&')+'launch='+encodeURIComponent(cfg.appKey)+'&challenge='+ch)};",
  "var hash=location.hash.replace(/^#/,'');",
  "if(/(^|&)torch_(code|api|test|role)=/.test(hash)){",
  "var p=new URLSearchParams(hash),code=p.get('torch_code')||'';",
  "['torch_code','torch_api','torch_test','torch_role'].forEach(function(n){p.delete(n)});",
  "var rest=p.toString(),clean=location.pathname+location.search+(rest?'#'+rest:'');",
  "history.replaceState(history.state,'',clean);",
  "if(code){var verifier='';try{var saved=JSON.parse(sessionStorage.getItem(KEY)||'null');sessionStorage.removeItem(KEY);",
  "if(saved&&saved.verifier&&Date.now()-saved.at<600000)verifier=saved.verifier}catch(e){}",
  "post('/torch/session',verifier?{code:code,verifier:verifier}:{code:code}).then(function(r){if(r.ok)location.replace(clean)})}}",
  "setInterval(function(){post('/torch/refresh').catch(function(){})},240000)",
  "})()",
].join("");

/** Send the visitor to the Torch Labs launcher (defined by the script above). */
export function startTorchLogin() {
  return globalThis.__torchLogin?.();
}
