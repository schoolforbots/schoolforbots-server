// Lint for the admin pages. It is not a style check: it only catches what the shared components and the theme tokens
// are there to prevent, so a page does not quietly draw its own form field or pick its own colour or size.
//
// The parser is Babel's: typescript-eslint parses with TypeScript's JavaScript API, which TypeScript 7 (the version
// these pages build with) no longer has. Babel reads TypeScript and JSX on its own, which is all these rules need.
import babelParser from '@babel/eslint-parser'

const rule = (selector, message) => ({ selector, message })

// Raw form and table elements, outside the shared components. Rows and cells (`<tr>`, `<th>`, `<td>`) are left alone:
// a page writes them inside `DataTable` (components/Tables.tsx) with the `CELL`, `NUM` and `ROW_HEAD` classes.
const element = (names) => `JSXOpeningElement > JSXIdentifier.name[name=/^(${names})$/]`
const rawElements = [
  rule(element('button'), 'Use Button (components/ui/button.tsx) instead of a raw <button>.'),
  rule(element('input'), 'Use Input, Checkbox or RadioGroup (components/ui/) instead of a raw <input>.'),
  rule(element('textarea'), 'Use Textarea (components/ui/textarea.tsx) instead of a raw <textarea>.'),
  rule(element('select'), 'Use NativeSelect (components/ui/native-select.tsx) instead of a raw <select>.'),
  rule(
    element('table|thead|tbody|tfoot'),
    'Use DataTable (components/Tables.tsx) or Table, TableHeader and TableBody (components/ui/table.tsx) instead of a raw table element.',
  ),
]

// Where class names are written: a className, or the strings given to cn(), cx(), clsx() or cva().
const CLASSES = ["JSXAttribute[name.name='className']", 'CallExpression[callee.name=/^(cn|cx|clsx|cva)$/]']
// A string, or a piece of a template string, whose text passes `test`.
const text = (test) => [`Literal[value=${test}]`, `TemplateElement[value.raw=${test}]`]
// One selector for several, so a string that several of them match is reported once.
const any = (selectors) => `:matches(${selectors.join(', ')})`

const HEX = '/#[0-9a-fA-F]{3,8}\\b/'
// A Tailwind arbitrary colour (`bg-[#fafafa]`), caught in any string, class names kept in a constant included.
const ARBITRARY_HEX = '/\\[#[0-9a-fA-F]{3,8}\\]/'
// A Tailwind arbitrary length in px or rem (`w-[123px]`, `text-[13px]`, `-mt-[0.5rem]`), caught in any string too.
// Viewport lengths and calc() (`max-h-[60vh]`, `max-w-[calc(100vw-1rem)]`) and variants (`data-[state=open]:`) do not
// match.
const ARBITRARY_LENGTH = '/-\\[-?[0-9.]+(px|rem)\\]/'

const colourAndSize = [
  rule(
    any([...CLASSES.flatMap((where) => text(HEX).map((s) => `${where} ${s}`)), ...text(ARBITRARY_HEX)]),
    'No hex colours in class names: use a colour token from the @theme in styles.css.',
  ),
  rule(
    any(text(ARBITRARY_LENGTH)),
    'No arbitrary px or rem values in class names (like text-[13px]): use a spacing, size or text token from Tailwind or the @theme in styles.css.',
  ),
  rule(
    `JSXAttribute[name.name='style'] ${any(text(HEX))}`,
    'No hex colours in style: use a colour token (var(--color-...)) from the @theme in styles.css.',
  ),
]

export default [
  { ignores: ['dist/**', 'node_modules/**'] },
  {
    files: ['src/**/*.{ts,tsx}', 'mock/**/*.{ts,tsx}'],
    languageOptions: {
      parser: babelParser,
      parserOptions: {
        requireConfigFile: false,
        babelOptions: { babelrc: false, configFile: false, parserOpts: { plugins: ['jsx', 'typescript'] } },
      },
    },
    linterOptions: { reportUnusedDisableDirectives: 'error' },
    rules: { 'no-restricted-syntax': ['error', ...rawElements, ...colourAndSize] },
  },
  // The shared components draw the raw elements; tests and the mock school may use them as they like.
  {
    files: ['src/components/ui/**', 'src/ui.tsx', '**/*.test.{ts,tsx}', 'src/test-*.ts', 'mock/**'],
    rules: { 'no-restricted-syntax': ['error', ...colourAndSize] },
  },
]
