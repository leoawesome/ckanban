// How a look runs locked down (contracts/looks.md "How a look runs"). Two nested frames, both `sandbox="allow-scripts"`
// without allow-same-origin, so each has an opaque origin: no cookies, no storage of the board's, no reading the
// board's page, and a request to the board's API would be a cross-origin one with no credentials.
//
// 1. The host frame (built here, the same for every look): its first element is a <meta> content security policy that
//    blocks every network request (fetch, sockets, images and scripts from anywhere, forms, frames, workers). A srcdoc
//    frame inherits its parent's policy, so the look frame inside it gets the same policy and can't loosen it.
//    The host's frame-src also stops the look frame from navigating itself to any address (a frame's own policy can't
//    do that: a navigation is checked against the policy of the page that holds the frame).
// 2. The look frame: the look's index.html, after a short prelude (the same policy again, and an error reporter).
//
// The host relays messages: the board's to the look, the look's to the board. The board checks every message the
// look sends (lookKit.ts); the host only adds which side it came from.

/** Every network door shut. 'unsafe-inline' only lets the look's own inline scripts and styles run; images, fonts and
 *  media only from data: and blob: URLs the look makes itself. `webrtc 'block'` is ignored by browsers that don't know
 *  it yet; the prelude below removes the WebRTC constructors for them. */
export const LOOK_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src data:",
  "media-src data: blob:",
  "connect-src 'none'",
  "frame-src 'none'",
  "child-src 'none'",
  "worker-src 'none'",
  "object-src 'none'",
  "manifest-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "webrtc 'block'",
].join("; ");

/** The sandbox of both frames: scripts only (no same origin, forms, popups, top navigation, downloads or modals). */
export const LOOK_SANDBOX = "allow-scripts";

/** Escapes text for a double-quoted HTML attribute. */
export const escapeAttr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const meta = `<meta http-equiv="Content-Security-Policy" content="${escapeAttr(LOOK_CSP)}">`;

/** Runs first in the look frame: reports errors before the look is ready (the board falls back to the plain board),
 *  and takes away WebRTC (a peer connection can reach outside servers, and no policy blocks it in every browser). */
const PRELUDE = `<meta charset="utf-8">${meta}<script>(function(){
var gone=["RTCPeerConnection","webkitRTCPeerConnection","RTCDataChannel","RTCIceTransport","RTCSctpTransport"];
for(var i=0;i<gone.length;i++){try{Object.defineProperty(window,gone[i],{value:undefined,configurable:false,writable:false})}catch(e){}}
addEventListener("error",function(e){try{parent.postMessage({type:"ck-host-error",message:String(e.message||"error")},"*")}catch(x){}});
})()</script>`;

/** The look's page with the prelude in front of everything it has (before its doctype too: a look whose page has a
 *  doctype keeps standards mode through the one we add). */
export function lookDocument(html: string): string {
  return `<!doctype html>${PRELUDE}${html.replace(/^\s*<!doctype[^>]*>/i, "")}`;
}

/**
 * The host frame's page. Messages from the board (its parent) go to the look; messages from the look go to the board
 * as { from: "look", data }. It tells the board when the look frame loads again (it navigated, which the policy should
 * have stopped, or reloaded): { from: "host", kind: "reloaded" }, and of an error in the look: kind "error".
 */
export function hostDocument(lookHtml: string): string {
  return `<!doctype html><meta charset="utf-8">${meta}`
    + `<style>html,body{margin:0;height:100%;overflow:hidden;background:transparent}iframe{display:block;border:0;width:100%;height:100%}</style>`
    + `<iframe id="look" sandbox="${LOOK_SANDBOX}" title="Look" srcdoc="${escapeAttr(lookDocument(lookHtml))}"></iframe>`
    + `<script>(function(){var f=document.getElementById("look"),w=f.contentWindow,loads=0;
f.addEventListener("load",function(){loads++;if(loads>1)parent.postMessage({from:"host",kind:"reloaded"},"*")});
addEventListener("message",function(e){
if(e.source===parent){w.postMessage(e.data,"*");return}
if(e.source!==w)return;
var d=e.data;
if(d&&typeof d==="object"&&d.type==="ck-host-error"){parent.postMessage({from:"host",kind:"error",message:String(d.message).slice(0,300)},"*");return}
parent.postMessage({from:"look",data:d},"*");
});
addEventListener("focus",function(){try{f.focus()}catch(x){}});
})()</script>`;
}
