// The illustration uses B's 240 x 144 coordinates. Paints are local to each SVG, including on a drag copy.
export function Paints({ id, small, cool }: { id: string; small: boolean; cool: boolean }) {
  function gradient(name: string, colors: string[], x = 0, y = 1) {
    return <linearGradient id={id + name} x2={x} y2={y}>
      {colors.map((color, i) => <stop key={i} offset={i / (colors.length - 1)} stopColor={color} />)}
    </linearGradient>;
  }
  return <defs>
    {gradient("wall", cool ? ["#cee9e2","#e8f4ed","#a5d6d0"] : ["#f7dfbc","#fff4dc","#edbf8f"], 1, .8)}
    {gradient("night", ["#27324f","#545383","#ada1bb"])}
    {gradient("wood", ["#f9cf91","#d9a06b","#b77a4b"])}
    {gradient("edge", ["#a36840","#c48956"])}
    {gradient("screen", ["#a8bac8","#8096a8","#5b7085"], 1)}
    <radialGradient id={id+"shade"} cx=".4" cy=".22" r=".8">
      <stop stopColor="white" stopOpacity=".16"/><stop offset=".48" stopOpacity="0"/><stop offset="1" stopOpacity=".4"/>
    </radialGradient>
    {!small && <>
      {gradient("sky", ["#87c7dc","#ecf3dc","#ffe9b6"])}
      {gradient("dusk", ["#152143","#384d7f"])}
      {gradient("lamp", ["#f0985f","#b84a2c"])}
      {gradient("pot", ["#b66344","#eea171","#b46241"], 1, 0)}
      {gradient("cup", ["#954e35","#ea875b","#ba5b36"], 1, 0)}
      <radialGradient id={id+"light"}><stop stopColor="#ffe789"/><stop offset="1" stopColor="#ffe078" stopOpacity="0"/></radialGradient>
    </>}
  </defs>;
}

export function Spark({ x, y, r }: { x: number; y: number; r: number }) {
  return <path transform={`translate(${x} ${y}) scale(${r})`} d="M0 -1.3Q.1 -.12 1 0Q.12 .12 0 1.3Q-.12 .12 -1 0Q-.12 -.12 0 -1.3" fill="#fffdeb"/>;
}

export function Room({ id, small, visitor }: { id: string; small: boolean; visitor: boolean }) {
  const paint = (name: string) => `url(#${id}${name})`;
  return <>
    <rect width="240" height="144" fill={paint("wall")}/>
    <g className="md-night">
      <rect width="240" height="144" fill={paint("night")}/>
      {small && <><path d="M184 15A21 21 0 1 0 206 41A24 24 0 0 1 184 15" fill="#ffe9a9"/><Spark x={223} y={22} r={4}/></>}
      <Spark x={35} y={23} r={3}/><Spark x={59} y={36} r={2}/><Spark x={132} y={12} r={2}/>
    </g>
    {!small && <>
      <path className="md-day" d="M85 0H132L46 126H-1ZM144 0H154L68 126H58Z" fill="#ffffff42"/>
      <rect x="157" y="10" width="67" height="80" rx="27" fill="#62341f19"/>
      <rect x="155" y="8" width="67" height="80" rx="27" fill="#fffbf0"/>
      <rect x="159" y="12" width="59" height="72" rx="24" fill={paint("sky")}/>
      <circle cx="202" cy="30" r="7" fill="#fff2b4"/>
      <path d="M165 43Q168 34 171 39Q175 29 182 37Q195 38 192 45H166Z" fill="#fffdf4"/>
      <path d="M160 66Q173 52 188 63T217 56L214 77Q213 82 196 83H178Q164 83 160 68" fill="#9fbe9e"/>
      <g className="md-night">
        <rect x="159" y="12" width="59" height="72" rx="24" fill={paint("dusk")}/>
        <path d="M178 21A10 10 0 1 0 185 36A12 12 0 0 1 178 21" fill="#ffeaa4"/>
        <Spark x={201} y={26} r={2}/><Spark x={209} y={39} r={1.5}/>
        <path d="M160 66Q173 52 188 63T217 56L214 77Q213 82 196 83H178Q164 83 160 68" fill="#374264"/>
      </g>
      <path stroke="#fffbf0" strokeWidth="4" d="M188 12V84M159 49H218"/>
      <rect x="151" y="81" width="75" height="7" rx="3" fill="#dec7a5"/>
      <rect x="151" y="80" width="75" height="4" rx="2" fill="#fff9ea"/>
      <g transform="translate(21 28) rotate(-7)">
        <path fill="#814e1a20" d="M-7 -7h22v24h-22Z"/><path fill="#f9cc68" d="M-8 -9h22v24h-22Z"/>
        <path d="M-4 1L0 5L7 -3" fill="none" stroke="#855330" strokeWidth="2"/><circle cx="3" cy="-8" r="2" fill="#ca5d40"/>
      </g>
      <path d="M12 117L28 67L47 45" fill="none" stroke="#785138" strokeWidth="5"/>
      <path d="M11 117L27 66L46 44" fill="none" stroke="#bf8c55" strokeWidth="2.5"/>
      <circle cx="28" cy="67" r="4" stroke="#8c5e39" strokeWidth="2" fill="#edce93"/>
      <circle className="md-day" cx="51" cy="57" r="54" fill={paint("light")}/>
      <g transform="translate(46 47) rotate(-25)">
        <circle cy="-8" r="4" fill="#9f4b2e"/>
        <path d="M-14 6Q-9 -12 0 -10Q9 -11 14 6Z" fill={paint("lamp")}/>
        <ellipse cy="6" rx="14" ry="3" fill="#774b3f"/>
        <g className="md-day"><ellipse cy="6" rx="14" ry="3" fill="#ffe296"/><circle cy="7" r="4" fill="#fff9be"/></g>
      </g>
      <rect x="3" y="112" width="26" height="7" rx="3" fill="#9a6539"/>
      {!visitor && <g transform="translate(214 100)">
        <path d="M0 2L-1 -22M0 -6L12 -18M0 -4L-12 -14" stroke="#446142" strokeWidth="2"/>
        <ellipse transform="translate(-9 -15) rotate(-48)" rx="5" ry="11" fill="#518061"/>
        <ellipse cy="-23" rx="5" ry="11" fill="#79a465"/>
        <ellipse transform="translate(10 -16) rotate(44)" rx="5" ry="11" fill="#48765d"/>
        <path d="M-11 -3H11L8 17H-8Z" fill={paint("pot")}/><rect x="-13" y="-5" width="26" height="6" rx="2" fill="#cc784f"/>
      </g>}
    </>}
  </>;
}

export function Desktop({ id, small }: { id: string; small: boolean }) {
  return <>
    <rect y="117" width="240" height="27" fill={`url(#${id}wood)`}/>
    <rect y="130" width="240" height="14" fill={`url(#${id}edge)`}/>
    <path d="M0 131H240" stroke="#f3c58e" strokeWidth="1.5"/>
    <path d="M6 137Q48 135 90 138T162 137M120 134Q162 136 221 134M23 141H61M192 140H230" stroke="#92563059" fill="none"/>
    <rect className="md-night" y="117" width="240" height="27" fill="#35294a64"/>
    <ellipse cx="109" cy="121" rx="67" ry="5" fill="#55261338"/>
    {!small && <>
      <rect x="65" y="113" width="87" height="10" rx="4" fill="#414955"/>
      <rect x="65" y="112" width="87" height="8" rx="3" fill="#c2cbd1"/>
      <path d="M70 115h36" stroke="#52616d" strokeWidth="3" strokeDasharray="4 2"/>
      <ellipse cx="43" cy="122" rx="15" ry="3" fill="#77411f42"/>
      <path d="M36 106Q23 102 28 113Q30 117 36 115" fill="none" stroke="#ad5835" strokeWidth="3.5"/>
      <rect x="33" y="101" width="19" height="20" rx="5" fill={`url(#${id}cup)`}/>
      <ellipse cx="42.5" cy="102" rx="9.5" ry="2.6" fill="#f7c69c"/>
      <ellipse cx="42.5" cy="102" rx="7.4" ry="1.65" fill="#703d2b"/>
      <path className="md-steam" d="M41 98q-3 -4 0 -7t0 -6" fill="none" stroke="#fff8e8" strokeWidth="2"/>
    </>}
  </>;
}

export function Letter() {
  return <g className="md-letter">
    <g transform="translate(169 111) rotate(-15)">
      <rect x="-20" y="-12" width="40" height="27" rx="3" fill="#5337213b"/>
      <rect x="-20" y="-14" width="40" height="26" rx="3" fill="#fff3d8"/>
      <path d="M-19 10L0 -5L19 10" fill="#f2d6a3" stroke="#dbba7b"/>
      <path d="M-19 -12L-2 1Q0 3 2 1L19 -12" fill="#fffdf7" stroke="#c8a778"/>
      <circle cy="1" r="4" fill="#be5935"/><circle cx="-1" r="1.5" fill="#e08260"/>
    </g>
    <g className="md-glint"><Spark x={185} y={90} r={7}/><Spark x={196} y={97} r={4}/></g>
  </g>;
}
