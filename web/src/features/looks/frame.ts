// How a look runs locked down (contracts/looks.md "How a look runs"). Two nested frames, both `sandbox="allow-scripts"`
// without allow-same-origin, so each has an opaque origin: no cookies, no storage of the board's, no reading the
// board's page, and a request to the board's API would be a cross-origin one with no credentials.
//
// 1. The host frame (built here, the same for every look): its first element is a <meta> content security policy that
//    blocks every network request (fetch, sockets, images and scripts from anywhere, forms, frames, workers). A srcdoc
//    frame inherits its parent's policy, so the look frame inside it gets the same policy and can't loosen it.
//    The host's frame-src also stops the look frame from loading another address (a frame's own policy can't do that:
//    a navigation is checked against the policy of the page that holds the frame). Chrome still looks up the address
//    and opens a connection to it before the policy blocks the navigation, so a look can spell data into a host name
//    and send it out that way; nothing inside the page can stop it. The board switches off a look that tries
//    (LookView.tsx), and the guide tells users to use only looks they trust.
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

/** Browser features a frame may not use, beyond the policy: the ones that make requests of their own (ad and
 *  attribution reporting, sign-in and payment prompts that fetch from other servers). Set on both frames. */
export const LOOK_ALLOW = ["attribution-reporting", "browsing-topics", "join-ad-interest-group", "run-ad-auction", "shared-storage",
  "shared-storage-select-url", "private-aggregation", "identity-credentials-get", "payment", "publickey-credentials-get",
  "publickey-credentials-create", "otp-credentials", "storage-access", "fullscreen"].map((f) => `${f} 'none'`).join("; ");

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
 * off DNS prefetching, and keeps blocked elements (BLOCKED) out of the page: every way a script can make one is
 * replaced (createElement(NS), innerHTML, outerHTML, insertAdjacentHTML, setHTML(Unsafe), parseHTML(Unsafe),
 * DOMParser (text/html only), createContextualFragment, execCommand, customElements.define with `extends`),
 * document.write is gone (its pieces could join into a tag) and so is XSLT, and every way a node joins a tree
 * (appendChild, insertBefore, append, before, replaceWith, insertNode...) refuses one that is or holds a blocked
 * element, wherever it was made (another document, an XML entity). The page's own text was cleaned before it loaded.
 *
 * The look's script runs in the same window and can change any built-in after this, so the replacements never call
 * through anything it can reach: every original is kept here at the start and called with the saved Reflect.apply, tag
 * names are read character by character with saved string functions, and looked up in a map with no prototype. The
 * replacements can't be put back, and no untouched copy exists: the frame can't make frames or windows. A watcher
 * removes any blocked element that still turns up. This is best effort against a browser that fetches for a <link>
 * without asking the policy (contracts/looks.md says so).
 */
const PRELUDE = `<meta charset="utf-8">${meta}<meta http-equiv="x-dns-prefetch-control" content="off"><script>(function(){
var W=window,RA=Reflect.apply,DP=Object.defineProperty,GD=Object.getOwnPropertyDescriptor,S=String,CC=S.prototype.charCodeAt,SL=S.prototype.slice,
LOW="abcdefghijklmnopqrstuvwxyz",BAD=Object.create(null),N=${JSON.stringify(BLOCKED.split("|"))};
for(var i=0;i<N.length;i++)BAD[N[i]]=1;
var gone=["RTCPeerConnection","webkitRTCPeerConnection","RTCDataChannel","RTCIceTransport","RTCSctpTransport","XSLTProcessor"];
for(i=0;i<gone.length;i++){try{DP(W,gone[i],{value:undefined,configurable:false,writable:false})}catch(e){}}
function cc(s,i){return RA(CC,s,[i])}
function sl(s,a,b){return RA(SL,s,[a,b])}
function colon(s,a,b){var c=-1;for(var i=a;i<b;i++)if(cc(s,i)===58)c=i;return c}
function local(s,a,b){var o="",c=colon(s,a,b),i,k;for(i=c<0?a:c+1;i<b;i++){k=cc(s,i);o+=k>=65&&k<=90?sl(LOW,k-65,k-64):sl(s,i,i+1)}return o}
function bad(s){return BAD[local(s,0,s.length)]===1}
function nameChar(k){return(k>=97&&k<=122)||(k>=65&&k<=90)||(k>=48&&k<=57)||k===45||k===46||k===95||k===58}
function end(k){return k!==k||k===32||k===9||k===10||k===12||k===13||k===47||k===62}
function clean(v){var s=S(v),n=s.length,o="",last=0,i=0,j,k,c,at;
while(i<n){if(cc(s,i)!==60){i++;continue}j=i+1;if(j<n&&cc(s,j)===47)j++;k=j;while(k<n&&nameChar(cc(s,k)))k++;
if(k>j&&end(k<n?cc(s,k):NaN)&&BAD[local(s,j,k)]===1){c=colon(s,j,k);at=c<0?j:c+1;o+=sl(s,last,at)+"x-";last=at}i=k>j?k:i+1}
return o+sl(s,last,n)}
function lock(o,k,d){if(!o)return;d.configurable=false;try{DP(o,k,d)}catch(e){}}
function args(L,x0,x1,x2){return L>2?[x0,x1,x2]:L>1?[x0,x1]:L>0?[x0]:[]}
function arg(o,k,n){var f=o&&o[k];if(typeof f!=="function")return;lock(o,k,{writable:false,value:function(a0,a1,a2){var L=arguments.length;
if(n===0&&L>0)a0=clean(a0);if(n===1&&L>1)a1=clean(a1);if(n===2&&L>2)a2=clean(a2);return RA(f,this,args(L,a0,a1,a2))}})}
function set(o,k){var d=o&&GD(o,k);if(!d||!d.set)return;var g=d.get,st=d.set;lock(o,k,{enumerable:d.enumerable,get:g,set:function(v){RA(st,this,[clean(v)])}})}
function none(o,k){if(o&&typeof o[k]==="function")lock(o,k,{writable:false,value:function(){}})}
var D=Document.prototype,E=Element.prototype,R=W.ShadowRoot&&ShadowRoot.prototype,CR=W.CustomElementRegistry&&CustomElementRegistry.prototype;
var ce=D.createElement,cn=D.createElementNS,def=CR&&CR.define;
lock(D,"createElement",{writable:false,value:function(n,o){var s=S(n);if(bad(s))s="x-"+s;return RA(ce,this,arguments.length>1?[s,o]:[s])}});
lock(D,"createElementNS",{writable:false,value:function(ns,n,o){var s=S(n),c;if(bad(s)){c=colon(s,0,s.length);s=sl(s,0,c+1)+"x-"+sl(s,c+1,s.length)}return RA(cn,this,arguments.length>2?[ns,s,o]:[ns,s])}});
if(def)lock(CR,"define",{writable:false,value:function(name,ctor,opts){var x=opts===undefined||opts===null?undefined:opts.extends;
if(x===undefined)return RA(def,this,[name,ctor]);var e=S(x);if(bad(e))throw new TypeError("A look can't extend <"+e+">");return RA(def,this,[name,ctor,{extends:e}])}});
set(E,"innerHTML");set(E,"outerHTML");set(R,"innerHTML");
arg(E,"insertAdjacentHTML",1);arg(E,"setHTMLUnsafe",0);arg(E,"setHTML",0);arg(R,"setHTMLUnsafe",0);arg(R,"setHTML",0);
arg(Document,"parseHTMLUnsafe",0);arg(Document,"parseHTML",0);
arg(W.Range&&Range.prototype,"createContextualFragment",0);arg(D,"execCommand",2);
none(D,"write");none(D,"writeln");none(D,"open");
var QS=E.querySelectorAll,RM=E.remove,SEL=${JSON.stringify(BLOCKED.replace(/\|/g, ","))},LN=GD(E,"localName").get,NT=GD(Node.prototype,"nodeType").get,
AN=GD(MutationRecord.prototype,"addedNodes").get,NL=GD(NodeList.prototype,"length").get,IT=NodeList.prototype.item;
var FQ=DocumentFragment.prototype.querySelectorAll;
function risky(x){if(x===null||(typeof x!=="object"&&typeof x!=="function"))return false;var t;try{t=RA(NT,x,[])}catch(e){return false}
if(t===1){var l=S(RA(LN,x,[]));return BAD[local(l,0,l.length)]===1||RA(NL,RA(QS,x,[SEL]),[])>0}
if(t===11)return RA(NL,RA(FQ,x,[SEL]),[])>0;return false}
function guard(o,k){var f=o&&o[k];if(typeof f!=="function")return;lock(o,k,{writable:false,value:function(){var L=arguments.length;
for(var i=0;i<L;i++)if(risky(arguments[i]))throw new TypeError("A look can't add link, frame or object elements");return RA(f,this,arguments)}})}
var NP=Node.prototype,ins=[[NP,"appendChild","insertBefore","replaceChild"],[E,"append","prepend","before","after","replaceWith","replaceChildren","insertAdjacentElement","moveBefore"],
[D,"append","prepend","replaceChildren","moveBefore"],[DocumentFragment.prototype,"append","prepend","replaceChildren","moveBefore"],
[CharacterData.prototype,"before","after","replaceWith"],[DocumentType.prototype,"before","after","replaceWith"],[W.Range&&Range.prototype,"insertNode","surroundContents"]];
for(i=0;i<ins.length;i++)for(var j=1;j<ins[i].length;j++)guard(ins[i][0],ins[i][j]);
var PF=W.DOMParser&&DOMParser.prototype.parseFromString;
if(PF)lock(DOMParser.prototype,"parseFromString",{writable:false,value:function(t,ty){var y=S(ty);if(y!=="text/html")throw new TypeError("A look can parse only text/html");return RA(PF,this,[clean(t),y])}});
function cut(n){if(!n||RA(NT,n,[])!==1)return;var l=S(RA(LN,n,[]));if(BAD[local(l,0,l.length)]===1){RA(RM,n,[]);return}
var q=RA(QS,n,[SEL]),c=RA(NL,q,[]);for(var j=0;j<c;j++)RA(RM,RA(IT,q,[j]),[])}
new MutationObserver(function(ms){for(var i=0;i<ms.length;i++){var a=RA(AN,ms[i],[]),c=RA(NL,a,[]);for(var j=0;j<c;j++)cut(RA(IT,a,[j]))}}).observe(document,{childList:true,subtree:true});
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
 * A look's "open", "new" or "move" request carries `tap: true` only when the user just tapped in the look (the
 * browser's user activation, which a tap or drag in the look gives this frame too and a tap on the board doesn't).
 * An "open" or "new" with the tap also carries `fresh: true` if it is the first since the activation last ended, or
 * since the board said the window the look opened was closed (the board's { type: "ck-host-rearm" }, which this frame
 * keeps and never passes to the look; the look can't send it, as only the board is this frame's parent). LookView.tsx
 * decides what the marks allow: a built-in look's open needs the tap, any other look's needs both, so one tap gives it
 * one open. The look can't set either mark (it only fills `data`). Known and accepted: a re-arm while the browser still
 * counts the first tap (about 5 seconds) lets a look that isn't built in open once more without a new tap, after the
 * user closed the window it opened (only opens a held ticket again; never a move).
 * Kit 4, a long mouse drag: a mouse press gives the tap mark, letting go of the mouse gives none, and the browser drops
 * the mark about 5 seconds after the press. So a look says { type: "drag" } when a drag starts; if the mark is on then,
 * this frame notes the time (the note goes no further), and the next "move" within DRAG_MS carries the tap mark even
 * after the browser dropped it. Any move uses the note up: one move per drag. Only built-in looks may move at all.
 */
/** How long after a drag started (with the tap mark on) its one move still counts. */
export const DRAG_MS = 30_000;

export function hostDocument(lookHtml: string): string {
  return `<!doctype html><meta charset="utf-8">${meta}`
    + `<style>html,body{margin:0;height:100%;overflow:hidden;background:transparent}iframe{display:block;border:0;width:100%;height:100%}</style>`
    + `<iframe id="look" sandbox="${LOOK_SANDBOX}" allow="${LOOK_ALLOW}" title="Look" srcdoc="${escapeAttr(lookDocument(lookHtml))}"></iframe>`
    + `<script>(function(){var f=document.getElementById("look"),w=f.contentWindow,loads=0,armed=true,poll=0,dragAt=0;
function fresh(){if(!armed)return false;armed=false;
poll=setInterval(function(){if(!navigator.userActivation.isActive){armed=true;clearInterval(poll)}},200);return true}
f.addEventListener("load",function(){loads++;if(loads>1)parent.postMessage({from:"host",kind:"reloaded"},"*")});
addEventListener("message",function(e){
if(e.source===parent){var b=e.data;if(b&&typeof b==="object"&&b.type==="ck-host-rearm"){armed=true;clearInterval(poll);return}w.postMessage(b,"*");return}
if(e.source!==w)return;
var d=e.data;
if(d&&typeof d==="object"&&d.type==="ck-host-error"){parent.postMessage({from:"host",kind:"error",message:String(d.message).slice(0,300)},"*");return}
var y=d&&typeof d==="object"?d.type:"",u=navigator.userActivation,on=!!(u&&u.isActive);
if(y==="drag"){dragAt=on?Date.now():0;return}
var t=!!((y==="open"||y==="new"||y==="move")&&on),n=t&&y!=="move"&&fresh();
if(y==="move"){if(!t&&dragAt&&Date.now()-dragAt<${DRAG_MS})t=true;dragAt=0}
parent.postMessage({from:"look",data:d,tap:t,fresh:n},"*");
});
addEventListener("focus",function(){try{f.focus()}catch(x){}});
})()</script>`;
}
