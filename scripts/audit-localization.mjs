import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import ts from 'typescript';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = relative => readFileSync(path.join(root, relative), 'utf8');
const languages = JSON.parse(read('shared/languages.json'));
const source = JSON.parse(read('DoseBuddy_frontend/locales/en.json'));
const isPlural = value => value && typeof value === 'object' && !Array.isArray(value) &&
  'other' in value && Object.keys(value).every(key => ['zero', 'one', 'two', 'few', 'many', 'other'].includes(key));
const flatten = (object, prefix = '') => Object.fromEntries(Object.entries(object).flatMap(([name, value]) => {
  const key = prefix ? `${prefix}.${name}` : name;
  return typeof value === 'string' || isPlural(value)
    ? [[key, value]] : Object.entries(flatten(value, key));
}));
const english = flatten(source);
const html = read('DoseBuddy_frontend/index.html');
const sourceFiles = [
  ...readdirSync(path.join(root, 'DoseBuddy_frontend')).filter(name => name.endsWith('.js') &&
    !name.endsWith('.min.js') && name !== 'sw.js').map(name => `DoseBuddy_frontend/${name}`),
  ...readdirSync(path.join(root, 'cloudflare-worker')).filter(name => name.endsWith('.ts')).map(name => `cloudflare-worker/${name}`)
];
const js = read('DoseBuddy_frontend/app.js');
const locations = (content, offset) => content.slice(0, offset).split('\n').length;
const visible = value => /[A-Za-z]{2}/.test(value) && !/^(?:https?:|\/api\/|data:)/.test(value.trim());
const rawHtml = [];
const cleanHtml = html.replace(/<!--[^]*?-->|<svg\b[^]*?<\/svg>|<style\b[^]*?<\/style>|<script\b[^]*?<\/script>/gi, match => ' '.repeat(match.length));
for (const match of cleanHtml.matchAll(/<([a-z][a-z0-9-]*)\b([^>]*)>([^<>]*)<\/\1>|<([a-z][a-z0-9-]*)\b([^>]*)>([^<>]+)</gi)) {
  const tag = match[1] || match[4];
  const attrs = match[2] || match[5];
  const value = (match[3] || match[6] || '').replace(/&[a-z]+;/gi, ' ').trim();
  if (!visible(value) || /data-i18n(?:-text-node)?=/.test(attrs)) continue;
  rawHtml.push({ line: locations(html, match.index), kind: 'text', tag, text: value.slice(0, 180) });
}
for (const match of cleanHtml.matchAll(/<([a-z][a-z0-9-]*)\b([^>]*)>/gi)) {
  const attrs = match[2];
  for (const attr of attrs.matchAll(/\b(placeholder|aria-label|title)="([^"]+)"/g)) {
    const keyAttr = `data-i18n-${attr[1]}=`;
    if (!visible(attr[2]) || attrs.includes(keyAttr)) continue;
    rawHtml.push({ line: locations(html, match.index), kind: attr[1], tag: match[1], text: attr[2].slice(0, 180) });
  }
}

const scanCode = (relative, content, scriptKind) => {
  const file = ts.createSourceFile(relative, content, ts.ScriptTarget.Latest, true, scriptKind);
  const results = [];
  const expressionText = node => node?.getText(file) || '';
  const literalValue = node => node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
    ? node.text : ts.isTemplateExpression(node) ? node.getText(file) : '';
  const add = (node, kind, value) => {
    if (visible(value) && !/translate\s*\(/.test(value))
      results.push({ line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1,
        kind, text: String(value).slice(0, 180) });
  };
  const visit = node => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(node.left) &&
      ['textContent', 'innerHTML', 'placeholder', 'title', 'ariaLabel'].includes(node.left.name.text)) {
      add(node, node.left.name.text, literalValue(node.right));
    }
    if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) &&
      ['label', 'message'].includes(node.name.text)) {
      add(node, node.name.text, literalValue(node.initializer));
    }
    if (ts.isCallExpression(node) &&
      ['showToast', 'setAttribute'].includes(expressionText(node.expression).split('.').at(-1))) {
      const method = expressionText(node.expression).split('.').at(-1);
      const label = method === 'setAttribute' ? literalValue(node.arguments[0]) : 'toast';
      if (method === 'showToast' || ['aria-label', 'title'].includes(label))
        add(node, label, literalValue(node.arguments[method === 'showToast' ? 0 : 1]));
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return results.map(result => ({ file: relative, ...result }));
};
const rawCode = sourceFiles.flatMap(relative => scanCode(relative, read(relative),
  relative.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS));
const keyReferences = [
  ...[...html.matchAll(/data-i18n(?:-text-node|-placeholder|-aria-label)?="([^"]+)"/g)].map(match => match[1]),
  ...[...js.matchAll(/\btranslate\(["']([^"']+)["']/g)].map(match => match[1])
];
const unknownKeys = [...new Set(keyReferences)].filter(key => !(key in english)).sort();
const catalogue = languages.map(language => {
  const pack = flatten(JSON.parse(read(`DoseBuddy_frontend/locales/${language.code}.json`)));
  const translated = Object.keys(pack).filter(key => key in english);
  const sameAsEnglish = translated.filter(key => JSON.stringify(pack[key]) === JSON.stringify(english[key]));
  return { code: language.code, status: language.status, translated: translated.length,
    total: Object.keys(english).length, missing: Object.keys(english).length - translated.length,
    sameAsEnglish: sameAsEnglish.length, humanReviewed: 0 };
});
const report = {
  scope: 'Static source inventory; rendered UI and dynamic API content require separate browser checks.',
  sourceCatalogueKeys: Object.keys(english).length,
  referencedKeys: [...new Set(keyReferences)].length,
  unknownKeys,
  unlocalizedHtml: rawHtml.map(item => ({ file: 'DoseBuddy_frontend/index.html', ...item })),
  rawCode,
  sourceFilesAudited: sourceFiles,
  rawCodeByFile: Object.fromEntries(sourceFiles.map(file => [file, rawCode.filter(item => item.file === file).length])),
  catalogue
};
if (process.argv.includes('--write')) {
  writeFileSync(path.join(root, 'docs/localization-audit.json'), JSON.stringify(report, null, 2) + '\n');
}
console.log(JSON.stringify({ keys: report.sourceCatalogueKeys, referenced: report.referencedKeys,
  unknownKeys: unknownKeys.length, rawHtml: rawHtml.length, rawCode: rawCode.length,
  translated: Object.fromEntries(catalogue.map(item => [item.code, `${item.translated}/${item.total}`])) }, null, 2));
if (unknownKeys.length) process.exitCode = 1;
