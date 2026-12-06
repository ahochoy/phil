import { createTheme, type MantineColorsTuple } from "@mantine/core";

// Ten shades, darkest to lightest, so Mantine's dark scheme lands on the design's surfaces.
const dark: MantineColorsTuple = [
  "#f2f3f5", // 0 text-1
  "#c9ccd3", // 1 text-2
  "#9aa0aa", // 2 text-3
  "#8a8f98", // 3 text-4
  "#2a2d33", // 4 border-4
  "#23262b", // 5 border-3
  "#1c1e22", // 6 raised-2
  "#16181c", // 7 raised
  "#0d0e11", // 8 surface-2
  "#08090a", // 9 bg
];

const blue: MantineColorsTuple = [
  "#eaf0ff",
  "#d3e0ff",
  "#a9c1ff",
  "#6e9bff",
  "#4a82f8",
  "#2d6bf5",
  "#2760dc",
  "#1f4fb8",
  "#183f93",
  "#102c68",
];

/** Mantine is used only for Modal, Popover, Select and form inputs; the theme keeps them on the tokens. */
export const theme = createTheme({
  fontFamily: "var(--font-sans)",
  fontFamilyMonospace: "var(--font-mono)",
  headings: { fontFamily: "var(--font-sans)" },
  defaultRadius: "md",
  radius: { xs: "4px", sm: "6px", md: "8px", lg: "10px", xl: "16px" },
  primaryColor: "blue",
  colors: { dark, blue },
  black: "#08090a",
  white: "#f2f3f5",
});
