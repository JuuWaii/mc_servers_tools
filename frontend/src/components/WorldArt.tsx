// Original isometric artwork. The same three visible faces are used for
// the toolbar mark, tiny server islands and the larger empty-state scene.
type Palette = readonly [string, string, string];
const stone: Palette = ["#a6b6c3", "#8095aa", "#526883"];
const earth: Palette = ["#d5aa72", "#bc8559", "#956041"];
const grass: Palette = ["#a6d873", "#75b45b", "#4e9458"];
const pine: Palette = ["#60b792", "#38997e", "#236d67"];
const blue: Palette = ["#54acf8", "#247fe1", "#1454ac"];

function Block({ x, y, radius, height, colors }: {
  x: number; y: number; radius: number; height: number; colors: Palette;
}) {
  const rise = radius / 2;
  return <g transform={`translate(${x} ${y})`}>
    <path fill={colors[1]} d={`M-${radius} 0l${radius} ${rise}v${height}l-${radius} -${rise}z`} />
    <path fill={colors[2]} d={`M${radius} 0l-${radius} ${rise}v${height}l${radius} -${rise}z`} />
    <path fill={colors[0]} d={`M0 -${rise}L${radius} 0 0 ${rise} -${radius} 0Z`} />
  </g>;
}

export function ConsoleMark() {
  return <svg viewBox="0 0 36 36" width="34" height="34" aria-hidden="true">
    <Block x={18} y={20} radius={16} height={6} colors={blue} />
    <Block x={18} y={11} radius={16} height={6} colors={blue} />
    <path d="M9 10.5l9-4.5 9 4.5-4 2-5-2.5-5 2.5z" fill="#fff" />
    <path d="M24 24.5l5-2.5" stroke="#b2f7dc" strokeWidth="2" />
  </svg>;
}

function Tree({ x, y, scale = 1 }: { x: number; y: number; scale?: number }) {
  return <g transform={`translate(${x} ${y}) scale(${scale})`}>
    <path d="M0 1l15-9 16 7-16 8z" fill="#205848" opacity=".17" />
    <Block x={0} y={-16} radius={4} height={17} colors={earth} />
    <Block x={0} y={-23} radius={16} height={12} colors={pine} />
    <Block x={0} y={-33} radius={12} height={11} colors={pine} />
    <Block x={0} y={-43} radius={7} height={11} colors={pine} />
  </g>;
}

const biomes: Palette[] = [grass, ["#c3e6ff", "#78b6eb", "#5588bf"], ["#ffce83", "#ea9a56", "#b56745"],
  ["#c6b0f5", "#9575c9", "#6953a1"], ["#7fd5c9", "#4caeab", "#287b88"]];
export function ServerIsland({ id }: { id: string }) {
  const index = Array.from(id).reduce((sum, letter) => sum + letter.charCodeAt(0), 0) % biomes.length;
  const terrain = biomes[index] ?? grass;
  return <svg className="server-island" viewBox="0 0 52 52" aria-hidden="true">
    <Block x={26} y={30} radius={20} height={9} colors={stone} />
    <Block x={26} y={25} radius={23} height={7} colors={terrain} />
    <Block x={19} y={21} radius={11} height={5} colors={terrain} />
    {index === 2 ? <>
      <Block x={18} y={9} radius={7} height={12} colors={earth} />
      <Block x={18} y={7} radius={8} height={4} colors={terrain} />
      <Block x={29} y={18} radius={5} height={7} colors={earth} />
    </> : index === 3 ? <>
      <Block x={19} y={11} radius={3} height={10} colors={earth} />
      <Block x={19} y={9} radius={10} height={6} colors={["#ffc3cd", "#f584aa", "#c45886"]} />
      <Block x={30} y={19} radius={5} height={5} colors={terrain} />
    </> : <>
      <Tree x={18} y={22} scale={0.4} />
      <Tree x={30} y={25} scale={0.29} />
    </>}
    <Block x={35} y={28} radius={4} height={3} colors={stone} />
  </svg>;
}

export function WorldArt() {
  return <svg className="world-art" viewBox="0 0 340 230" aria-hidden="true">
    <g fill="currentColor">
      <path d="M19 84h20v-8h10V64h25v8h12v9h12v9H19zM242 44h12V33h16V22h21v9h13v8h16v9h-78z" />
      <path d="M274 102h14V91h18v7h12v9h-44zM80 34h12v-6h17v8h10v5H80z" opacity=".6" />
    </g>
    <path d="M63 166l106-49 111 49-111 55z" fill="#3273a7" opacity=".08" />
    <Block x={172} y={132} radius={68} height={32} colors={stone} />
    <Block x={170} y={112} radius={94} height={32} colors={earth} />
    <Block x={170} y={105} radius={96} height={12} colors={grass} />
    <path d="M74 108l96 48 96-48" fill="none" stroke="#fff" strokeOpacity=".25" strokeWidth="2" />
    <path d="M82 124l10 5v8l11 5v8l-21-10zm40 24 15 7v10l-15-7zm23 25 11 5v9l-11-6z" fill="#f8c18b" opacity=".5" />
    <path d="M183 165l12-6v8l-12 6zm26-7 14-7v8l-14 7zm28-13 10-5v-6l-10 5z" fill="#6b4436" opacity=".48" />
    <path d="M168 97l32 16-18 9 27 12-21 11-27-13-12 6-19-10 32-16-12-6z" fill="#54b9e9" />
    <path d="M188 144l21-10v52l-21 11z" fill="#2b8fce" />
    <path d="M188 144l8-4v52l-8 4z" fill="#70d4ff" />
    <path d="M203 144v27m-11-18v21" stroke="#d1f8fc" strokeWidth="3" />
    <path d="M179 197l17-9 21-5 6 5-22 11z" fill="#80d7ef" />
    <path d="M189 195l10-5 5 2-10 5z" fill="#d1f8fc" />
    <Block x={140} y={91} radius={47} height={13} colors={grass} />
    <Block x={140} y={84} radius={39} height={10} colors={grass} />
    <Tree x={111} y={93} scale={1.15} />
    <Tree x={138} y={78} scale={1.35} />
    <Tree x={151} y={95} scale={0.76} />
    <Block x={201} y={87} radius={31} height={17} colors={grass} />
    <Block x={201} y={64} radius={22} height={24} colors={["#fff0c7","#ffe1a8","#dfa873"]} />
    <path d="M176 66l25 12 26-13-25-12z" fill="#a34d42" />
    <path d="M174 65l10-24 23 12-9 24z" fill="#f38553" />
    <path d="M184 41l25-12 23 12-25 12z" fill="#ffb76a" />
    <path d="M207 53l25-12-5 24-29 12z" fill="#ce5742" />
    <path d="M186 86v-12l8 4v12m15-4v-8l8-4v8z" fill="#74544a" />
    <path d="M196 39V12" fill="none" stroke="#6a6f81" strokeWidth="3" />
    <path d="M197 11h20l-5 5 5 5h-20z" fill="#ea6448" />
    <Tree x={239} y={108} scale={0.76} />
    <Tree x={105} y={116} scale={0.6} />
    <Block x={152} y={133} radius={6} height={5} colors={stone} />
    <Block x={226} y={121} radius={7} height={5} colors={stone} />
    <Block x={58} y={137} radius={16} height={10} colors={earth} />
    <Block x={58} y={132} radius={16} height={6} colors={grass} />
    <Tree x={57} y={131} scale={0.53} />
    <Block x={282} y={146} radius={12} height={9} colors={stone} />
    <Block x={282} y={142} radius={12} height={4} colors={grass} />
    <Block x={79} y={171} radius={7} height={6} colors={stone} />
    <Block x={251} y={178} radius={5} height={5} colors={stone} />
    <g fill="#fff6ba"><path d="M122 107h4v4h-4zm7 4h4v4h-4zm85 5h4v4h-4zm-4-5h3v3h-3z" /></g>
  </svg>;
}
