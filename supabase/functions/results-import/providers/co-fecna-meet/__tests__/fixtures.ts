// Synthetic pages with the shape of a Meet Manager export. Every tournament here is invented.

export const indexPage = (name: string, dates: string, links = '<a href="260301F001.htm" target=main>#1 Women 14 400 IM </a><br>') => `<html><head><title>Index Page</title>
</head>
<body bgcolor="#FFFFCC" text="#000000">
<font color="#CC0033">
<h2 align="center"><font color="#CC0033">${name}  </h2></font>
<p align="center">${dates}<br>
<a href="0" target=main>
<p align="center"><b>HOME</b></a><br>
<p align="center">Note: All times are unofficial
<hr />
<a href="260301lastevt.htm" target=main><font color="#0000FF">Latest Completed Event </a><br>
<h3>Session 1 - 8:30 AM<br>
domingo 1/03/2026</h3>
<p>
${links}
</body></html>
`;

/** One byte per character: the test texts hold only characters windows-1252 writes with their own code point. */
export const latin = (text: string) => Uint8Array.from(text, (char) => char.charCodeAt(0));

/** A result row with the columns of the export: place, a name column of 15 characters, age, team code, seed and result. */
export const row = (place: string, name: string, age: number, team: string, seed: string, result: string, points = '') =>
  `${place.padStart(3)} <span></span>${name.padEnd(15)}  ${String(age).padStart(2)} ${team.padEnd(4)}              <span></span>   ${seed.padStart(8)}   ${result.padStart(8)}   ${points}`;

/** The split lines under a row of a long event. */
export const splits = `                 27.41        58.32 (30.91)
       10:07.91 (32.27)    10:40.39 (32.48)`;

export const eventPage = ({
  title = 'Event 1  Girls 14 Year Olds 100 LC Meter Freestyle',
  printed = '2/03/2026 - 15:50 PM',
  columns = 'Seed     Finals  Puntos',
  lines = [] as string[],
} = {}) => `<html><head><script>function nada() { return 1; }</script></head>
<body>
<p>
<pre>
 Organizacion Inventada de Prueba                    ${printed}
   2026 COPA INVENTADA - 1/03/2026 al 2/03/2026   
 
<b> ${title}</b>
=========================================================================
    Name            Age Team                 ${columns}
=========================================================================
${lines.join('\n')}
 
                 Combined Team Scores - Through Event 1                 
 
  1. Equipo Alfa                       518   2. Equipo Beta                   498
 11. Equipo Gama                        27                                       
</pre>
</p>
</body>
</html>
`;
