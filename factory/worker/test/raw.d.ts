// Vite's `?raw` suffix imports a file's text (used for the Pi log fixtures).
declare module "*?raw" {
  const text: string;
  export default text;
}
