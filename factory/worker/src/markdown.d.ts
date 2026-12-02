// Markdown files are bundled as text (the `Text` rule in wrangler.jsonc), so prompts load with the
// Worker instead of being read at run time.
declare module "*.md" {
  const text: string;
  export default text;
}
