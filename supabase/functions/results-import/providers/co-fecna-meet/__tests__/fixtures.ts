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
