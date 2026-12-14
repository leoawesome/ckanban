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

/**
 * Elements a look may not have, by tag name: links (Chrome starts a prerender for `<link rel="prerender">` without
 * asking the content security policy, so its address could carry board data out) and anything that makes a frame
 * (a child frame would be a fresh page without the prelude below). Matched with an optional XML prefix (`<x:link`).
 */
const BLOCKED = "link|iframe|frame|frameset|fencedframe|portal|object|embed";
const BLOCKED_TAG = new RegExp(`<(\\/?)([\\w.-]+:)?(${BLOCKED})(?=[\\s/>]|$)`, "gi");

/** A look's HTML text with every blocked tag renamed (`<link` becomes `<x-link`, a plain element that does nothing). */
export const cleanHtml = (html: string) => html.replace(BLOCKED_TAG, "<$1$2x-$3");

/**
 * Runs first in the look frame. It reports errors before the look is ready (the board falls back to the plain board),
 * takes away WebRTC (a peer connection can reach outside servers, and no policy blocks it in every browser), turns
 * off DNS prefetching, and keeps blocked elements (BLOCKED) out of the page: every way a script can make one goes
 * through cleanHtml or a renamed createElement (innerHTML, outerHTML, insertAdjacentHTML, setHTMLUnsafe, DOMParser,
 * createContextualFragment, execCommand), document.write is gone (its pieces could join into a tag) and so is XSLT.
 * The page's own text was cleaned before it loaded (lookDocument). The replaced functions can't be put back, and no
 * untouched copy exists: the frame can't make frames or windows. A watcher removes any blocked element that still
 * turns up, as a last net.
 */
const PRELUDE = `<meta charset="utf-8">${meta}<meta http-equiv="x-dns-prefetch-control" content="off"><script>(function(){
var gone=["RTCPeerConnection","webkitRTCPeerConnection","RTCDataChannel","RTCIceTransport","RTCSctpTransport","XSLTProcessor"];
for(var i=0;i<gone.length;i++){try{Object.defineProperty(window,gone[i],{value:undefined,configurable:false,writable:false})}catch(e){}}
var RE=new RegExp(${JSON.stringify(BLOCKED_TAG.source)},"gi"),TAG=new RegExp("^(?:[\\\\w.-]+:)?(?:${BLOCKED})$","i");
function clean(s){return String(s).replace(RE,"<$1$2x-$3")}
function lock(o,k,d){d.configurable=false;try{Object.defineProperty(o,k,d)}catch(e){}}
function arg(o,k,n){var f=o&&o[k];if(typeof f!=="function")return;lock(o,k,{writable:false,value:function(){var a=Array.prototype.slice.call(arguments);if(a.length>n)a[n]=clean(a[n]);return f.apply(this,a)}})}
function set(o,k){var d=o&&Object.getOwnPropertyDescriptor(o,k);if(!d||!d.set)return;lock(o,k,{enumerable:d.enumerable,get:d.get,set:function(v){d.set.call(this,clean(v))}})}
function none(o,k){if(o&&typeof o[k]==="function")lock(o,k,{writable:false,value:function(){}})}
var D=Document.prototype,E=Element.prototype,R=window.ShadowRoot&&ShadowRoot.prototype;
var ce=D.createElement,cn=D.createElementNS;
lock(D,"createElement",{writable:false,value:function(n,o){if(TAG.test(String(n)))n="x-"+n;return ce.call(this,n,o)}});
lock(D,"createElementNS",{writable:false,value:function(ns,n,o){var s=String(n),c=s.lastIndexOf(":");if(TAG.test(s))n=s.slice(0,c+1)+"x-"+s.slice(c+1);return cn.call(this,ns,n,o)}});
set(E,"innerHTML");set(E,"outerHTML");set(R,"innerHTML");
arg(E,"insertAdjacentHTML",1);arg(E,"setHTMLUnsafe",0);arg(E,"setHTML",0);arg(R,"setHTMLUnsafe",0);arg(R,"setHTML",0);
arg(Document,"parseHTMLUnsafe",0);arg(Document,"parseHTML",0);arg(window.DOMParser&&DOMParser.prototype,"parseFromString",0);
arg(window.Range&&Range.prototype,"createContextualFragment",0);arg(D,"execCommand",2);
none(D,"write");none(D,"writeln");none(D,"open");
function cut(n){if(!n||n.nodeType!==1)return;if(TAG.test(n.localName)){n.remove();return}if(n.querySelectorAll){var l=n.querySelectorAll("${BLOCKED.replace(/\|/g, ",")}");for(var j=0;j<l.length;j++)l[j].remove()}}
new MutationObserver(function(ms){for(var i=0;i<ms.length;i++){var m=ms[i];for(var j=0;j<m.addedNodes.length;j++)cut(m.addedNodes[j])}}).observe(document,{childList:true,subtree:true});
addEventListener("error",function(e){try{parent.postMessage({type:"ck-host-error",message:String(e.message||"error")},"*")}catch(x){}});
})()</script>`;

/** The look's page with the prelude in front of everything it has (before its doctype too: a look whose page has a
 *  doctype keeps standards mode through the one we add), and its text cleaned of blocked elements. */
export function lookDocument(html: string): string {
  return `<!doctype html>${PRELUDE}${cleanHtml(html.replace(/^\s*<!doctype[^>]*>/i, ""))}`;
}

/**
 * The host frame's page. Messages from the board (its parent) go to the look; messages from the look go to the board
 * as { from: "look", data }. It tells the board when the look frame loads again (it navigated, which the policy should
 * have stopped, or reloaded): { from: "host", kind: "reloaded" }, and of an error in the look: kind "error".
 * A look's "open" request carries `tap: true` only when the user just tapped in the look (the browser's user
 * activation, which a tap in the look gives this frame too and a tap on the board doesn't), once per tap: after one,
 * the next needs the activation to end and a new tap. The look can't set it (it only fills `data`).
 */
export function hostDocument(lookHtml: string): string {
  return `<!doctype html><meta charset="utf-8">${meta}`
    + `<style>html,body{margin:0;height:100%;overflow:hidden;background:transparent}iframe{display:block;border:0;width:100%;height:100%}</style>`
    + `<iframe id="look" sandbox="${LOOK_SANDBOX}" title="Look" srcdoc="${escapeAttr(lookDocument(lookHtml))}"></iframe>`
    + `<script>(function(){var f=document.getElementById("look"),w=f.contentWindow,loads=0,armed=true,poll=0;
function tap(){var u=navigator.userActivation;if(!armed||!u||!u.isActive)return false;armed=false;
poll=setInterval(function(){if(!navigator.userActivation.isActive){armed=true;clearInterval(poll)}},200);return true}
f.addEventListener("load",function(){loads++;if(loads>1)parent.postMessage({from:"host",kind:"reloaded"},"*")});
addEventListener("message",function(e){
if(e.source===parent){w.postMessage(e.data,"*");return}
if(e.source!==w)return;
var d=e.data;
if(d&&typeof d==="object"&&d.type==="ck-host-error"){parent.postMessage({from:"host",kind:"error",message:String(d.message).slice(0,300)},"*");return}
var t=!!(d&&typeof d==="object"&&d.type==="open")&&tap();
parent.postMessage({from:"look",data:d,tap:t},"*");
});
addEventListener("focus",function(){try{f.focus()}catch(x){}});
})()</script>`;
}
