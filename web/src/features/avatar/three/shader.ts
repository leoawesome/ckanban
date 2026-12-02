// The WebGL 1 shaders: one triangle over the frame, and a ray marcher that draws an animal from its parts
// (pack.ts) under soft studio light, eyes painted on the face, on a transparent background with a soft shadow.
import { MAXP } from "./pack";

export const VS = "attribute vec2 a;void main(){gl_Position=vec4(a,0.0,1.0);}";

/** Camera: distance and half view (tan) used by the shader; avatar3d.ts uses them for the size of one pixel. */
export const CAM_DIST = 4.4;
export const CAM_TAN = 0.36;

export const FS = `#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
#define MAXP ${MAXP}
uniform vec2 uRes;
uniform float uPx;
uniform float uMood;
uniform vec3 uRot;
uniform vec3 uOff;
uniform int uN;
uniform vec4 uP[MAXP];
uniform vec4 uS[MAXP];
uniform vec4 uC[MAXP];
uniform vec4 uQ[MAXP];
uniform vec3 uEye;
uniform vec3 uEyeCol;
uniform vec3 uRim;
uniform float uBlink;
uniform vec2 uLook;
uniform float uEyeScale;
mat3 HM;
vec3 HP;
mat3 rotY(float a){ float c = cos(a), s = sin(a); return mat3(c, 0.0, -s, 0.0, 1.0, 0.0, s, 0.0, c); }
mat3 rotX(float a){ float c = cos(a), s = sin(a); return mat3(1.0, 0.0, 0.0, 0.0, c, s, 0.0, -s, c); }
mat3 rotZ(float a){ float c = cos(a), s = sin(a); return mat3(c, s, 0.0, -s, c, 0.0, 0.0, 0.0, 1.0); }
vec3 qrot(vec4 q, vec3 v){ return v + 2.0 * cross(q.xyz, cross(q.xyz, v) + q.w * v); }
float smin(float a, float b, float k){ float h = max(k - abs(a - b), 0.0) / k; return min(a, b) - h * h * k * 0.25; }
float sdRoundCone(vec3 p, float r1, float r2, float h){
  float b = (r1 - r2) / h;
  float a = sqrt(1.0 - b * b);
  vec2 q = vec2(length(p.xz), p.y);
  float k = dot(q, vec2(-b, a));
  if (k < 0.0) return length(q) - r1;
  if (k > a * h) return length(q - vec2(0.0, h)) - r2;
  return dot(q, vec2(a, b)) - r1;
}
float primD(vec4 P, vec4 S, vec4 Q, vec3 p){
  vec3 q = qrot(Q, p - P.xyz);
  if (P.w < 0.5) return length(q) - S.x;
  if (P.w < 1.5) { float k0 = length(q / S.xyz); float k1 = length(q / (S.xyz * S.xyz)); return k0 * (k0 - 1.0) / k1; }
  if (P.w < 2.5) { q.y -= clamp(q.y, -S.y, S.y); return length(q) - S.x; }
  if (P.w < 3.5) return sdRoundCone(q, S.x, S.y, S.z);
  vec2 t = vec2(length(q.xy) - S.x, q.z);
  return (length(t) - (S.y + S.z * sin(atan(q.y, q.x) * 11.0))) * 0.6;
}
float map(vec3 p){
  vec3 hp = HM * (p - HP);
  float d = 100000.0;
  for (int i = 0; i < MAXP; i++) {
    if (i >= uN) break;
    float di = primD(uP[i], uS[i], uQ[i], hp);
    float k = uS[i].w;
    if (k > 0.0) d = smin(d, di, k); else d = min(d, di);
  }
  return d;
}
vec3 calcNormal(vec3 p){
  vec2 k = vec2(1.0, -1.0);
  float e = 0.0015;
  return normalize(k.xyy * map(p + k.xyy * e) + k.yyx * map(p + k.yyx * e) + k.yxy * map(p + k.yxy * e) + k.xxx * map(p + k.xxx * e));
}
float calcAO(vec3 p, vec3 n){
  float occ = 0.0;
  float sca = 1.0;
  for (int i = 0; i < 4; i++) {
    float h = 0.03 + 0.09 * float(i);
    occ += (h - map(p + n * h)) * sca;
    sca *= 0.75;
  }
  return clamp(1.0 - 1.8 * occ, 0.0, 1.0);
}
vec4 colorAt(vec3 hp){
  vec4 col = vec4(1.0);
  float dmin = 100000.0;
  for (int i = 0; i < MAXP; i++) {
    if (i >= uN) break;
    float di = primD(uP[i], uS[i], uQ[i], hp);
    if (di < dmin) { dmin = di; col = uC[i]; }
  }
  return col;
}
float tigerStripe(vec3 q){
  if (q.z < 0.0) return 0.0;
  if (q.y > 0.38 && abs(q.x) < 0.42) {
    float a = min(min(abs(q.x + 0.22), abs(q.x)), abs(q.x - 0.22));
    return a < 0.04 + 0.05 * (q.y - 0.38) ? 1.0 : 0.0;
  }
  if (abs(q.x) > 0.64 && abs(q.y) < 0.4) {
    float b = min(abs(q.y - 0.16), abs(q.y + 0.12));
    return b < 0.05 ? 1.0 : 0.0;
  }
  return 0.0;
}
float penguinMask(vec2 q){
  float a = length(q - vec2(-0.27, -0.06)) - 0.34;
  float b = length(q - vec2(0.27, -0.06)) - 0.34;
  float c = (length((q - vec2(0.0, -0.38)) / vec2(0.52, 0.42)) - 1.0) * 0.42;
  return min(min(a, b), c);
}
float sdBox2(vec2 p, vec2 b, float r){ vec2 q = abs(p) - b + r; return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r; }
float sdSeg2(vec2 p, vec2 a, vec2 b){ vec2 pa = p - a, ba = b - a; float h = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0); return length(pa - ba * h); }
float line(float d, float w){ return 1.0 - smoothstep(w - uPx * 0.5, w + uPx * 0.5, d); }
float whiskers(vec2 q){
  q.x = abs(q.x);
  return line(min(sdSeg2(q, vec2(0.5, -0.36), vec2(0.92, -0.32)), sdSeg2(q, vec2(0.5, -0.47), vec2(0.88, -0.57))), 0.02);
}
float frogMouth(vec2 q){
  float x = clamp(q.x, -0.48, 0.48);
  return line(length(q - vec2(x, -0.43 - 0.16 * (1.0 - x * x / 0.2304))), 0.035);
}
float arcUp(vec2 p, float r){ if (p.y >= 0.0) return abs(length(p) - r); return min(length(p - vec2(r, 0.0)), length(p + vec2(r, 0.0))); }
float eyeD(vec2 p, float s){
  float sy = max(1.0 - 0.9 * uBlink, 0.1);
  if (uMood < 0.5) return (length(vec2(p.x, p.y / sy)) - s) * sy;
  if (uMood < 1.5) { vec2 o = p - vec2(0.35 * s, 0.45 * s); return (length(vec2(o.x, o.y / sy)) - 0.8 * s) * sy; }
  if (uMood < 2.5) return sdBox2(p, vec2(1.15 * s, 0.38 * s), 0.38 * s);
  if (uMood < 3.5) return length(p) - 1.2 * s;
  if (uMood < 4.5) return arcUp(p + vec2(0.0, 0.25 * s), 0.95 * s) - 0.28 * s;
  return min(sdSeg2(p, vec2(-0.8 * s, -0.8 * s), vec2(0.8 * s, 0.8 * s)), sdSeg2(p, vec2(-0.8 * s, 0.8 * s), vec2(0.8 * s, -0.8 * s))) - 0.26 * s;
}
float glintD(vec2 p, float s){
  if (uMood < 0.5) return length(p - vec2(-0.32 * s, 0.38 * s)) - 0.3 * s * max(1.0 - uBlink, 0.0);
  if (uMood < 1.5) return length(p - vec2(0.1 * s, 0.75 * s)) - 0.25 * s * max(1.0 - uBlink, 0.0);
  if (uMood > 2.5 && uMood < 3.5) return length(p - vec2(-0.38 * s, 0.45 * s)) - 0.36 * s;
  return 1.0;
}
vec3 shade(vec3 p, vec3 rd){
  vec3 n = calcNormal(p);
  vec3 hp = HM * (p - HP);
  vec4 m = colorAt(hp);
  vec3 base = m.rgb;
  if (m.w > 0.5 && m.w < 1.5) base = mix(base, vec3(0.03, 0.02, 0.015), tigerStripe(hp));
  if (m.w > 1.5 && m.w < 2.5 && hp.z > 0.0 && penguinMask(hp.xy) < 0.0) base = vec3(0.86, 0.83, 0.78);
  if (m.w > 2.5 && m.w < 3.5 && hp.z > 0.1) base = mix(base, vec3(0.33, 0.35, 0.39), whiskers(hp.xy));
  if (m.w > 3.5 && m.w < 4.5 && hp.z > 0.2) base = mix(base, vec3(0.022, 0.19, 0.031), frogMouth(hp.xy));
  float gl = 0.0;
  float em = 0.0;
  if (hp.z > 0.2) {
    float s = uEye.z * uEyeScale;
    vec2 lk = uLook * uEye.z;
    vec2 l = hp.xy - vec2(-uEye.x, uEye.y) - lk;
    vec2 r = hp.xy - vec2(uEye.x, uEye.y) - lk;
    float w = uPx * 0.5;
    em = 1.0 - smoothstep(-w, w, min(eyeD(l, s), eyeD(r, s)));
    base = mix(base, uEyeCol, em);
    gl = 1.0 - smoothstep(-w, w, min(glintD(l, s), glintD(r, s)));
  }
  vec3 V = -rd;
  vec3 L1 = normalize(vec3(-0.5, 0.8, 0.9));
  vec3 L2 = normalize(vec3(0.9, 0.1, 0.4));
  float ao = calcAO(p, n);
  float d1 = clamp((dot(n, L1) + 0.25) / 1.25, 0.0, 1.0);
  float d2 = max(dot(n, L2), 0.0);
  float sky = 0.5 + 0.5 * n.y;
  vec3 col = base * (d1 * vec3(1.0, 0.96, 0.9) * 1.25 + d2 * vec3(0.55, 0.62, 0.75) * 0.35 + sky * vec3(0.33, 0.34, 0.37) * ao * 0.6);
  float sp = pow(max(dot(n, normalize(L1 + V)), 0.0), 36.0) * 0.25 * (1.0 - 0.85 * em);
  float fre = pow(1.0 - max(dot(n, V), 0.0), 3.0);
  // Dark fur (penguin, cat) gets a tighter, stronger back light so its outline stays crisp against the tile and
  // the soft shadow; lighter fur keeps the plain soft rim.
  float dark = 1.0 - smoothstep(0.02, 0.12, dot(m.rgb, vec3(0.2126, 0.7152, 0.0722)));
  float rimK = 0.4 * fre + dark * 0.9 * pow(fre, 2.0) * smoothstep(0.35, 0.75, fre);
  col = (col + sp + rimK * uRim * ao) * (0.55 + 0.45 * ao);
  return mix(col, vec3(1.0), gl * 0.9);
}
void main(){
  vec2 uv = (2.0 * gl_FragCoord.xy - uRes) / uRes.y;
  HM = rotZ(uRot.z) * rotX(uRot.y) * rotY(uRot.x);
  HP = uOff;
  vec3 ro = vec3(0.0, 0.05, ${CAM_DIST.toFixed(2)});
  vec3 rd = normalize(vec3(uv * ${CAM_TAN.toFixed(2)}, -1.0));
  float t = 2.4;
  float mind = 100.0;
  bool hit = false;
  for (int i = 0; i < 100; i++) {
    float h = map(ro + rd * t);
    mind = min(mind, h);
    if (h < 0.0008 * t) { hit = true; break; }
    t += h * 0.85;
    if (t > 7.0) break;
  }
  if (hit) {
    vec3 c = shade(ro + rd * t, rd);
    gl_FragColor = vec4(pow(1.0 - exp(-c * 1.4), vec3(0.4545)), 1.0);
  } else {
    gl_FragColor = vec4(0.0, 0.0, 0.0, 0.14 * exp(-max(mind, 0.0) * 10.0));
  }
}`;
