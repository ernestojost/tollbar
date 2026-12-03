import { readFileSync, writeFileSync } from 'node:fs';
const [src, out] = process.argv.slice(2);
let s = readFileSync(src, 'utf8');
s = s.replace(/⟦([\s\S]*?)¦([\s\S]*?)⟧/g, (_, en, es) => `<span class="en">${en}</span><span class="es">${es}</span>`);
s = s.replace(/(\d\.[1-9])00(?=[^\d])/g, '$1');
s = s.replace('<p class="cmt-f">▸ ', '<p class="cmt-f"><span class="tri"></span>');
if (/[⟦¦⟧]/.test(s)) throw new Error('unexpanded marker');
writeFileSync(out, s);
console.log('ok', s.length);
