import { cleanup, render, screen } from "@testing-library/react";
import { expect, test } from "vitest";
import { Button } from "./Button";
import { Chip } from "./Chip";
import { COLUMN_LABEL, COLUMNS } from "./columns";
import { DotGrid } from "./DotGrid";
import { DotWave } from "./DotWave";
import { ProjectIcon } from "./ProjectIcon";
import { StatusShape } from "./StatusShape";

test("each column's shape is labelled with the column name", () => {
  for (const column of COLUMNS) {
    render(<StatusShape column={column} />);
    expect(screen.getByRole("img", { name: COLUMN_LABEL[column] })).toBeInTheDocument();
    cleanup();
  }
});

test("columns run in board order", () => {
  expect(COLUMNS).toEqual(["incoming", "next", "progress", "needs", "review", "done"]);
});

test("a live shape blinks and a still one does not", () => {
  const { container, rerender } = render(<StatusShape column="progress" live />);
  expect(container.querySelector("[data-motion]")).not.toBeNull();
  rerender(<StatusShape column="progress" />);
  expect(container.querySelector("[data-motion]")).toBeNull();
});

test("project icon colour follows its tone", () => {
  const { container } = render(<ProjectIcon name="pebble" tone="needs" />);
  // jsdom does not resolve CSS variables, so assert the inline style itself.
  expect((container.firstElementChild as HTMLElement).style.color).toBe("var(--red)");
});

test("project icon is hidden from assistive tech", () => {
  const { container } = render(<ProjectIcon name="bean" tone="default" />);
  expect(container.firstElementChild).toHaveAttribute("aria-hidden", "true");
});

test("the dot wave is hidden from assistive tech", () => {
  const { container } = render(<DotWave variant="thinking" />);
  expect(container.firstElementChild).toHaveAttribute("aria-hidden", "true");
});

test("progress wave lights dots up to the percentage", () => {
  const { container } = render(<DotWave variant="progress" percent={50} />);
  const dots = container.querySelectorAll("[data-dot]");
  const lit = container.querySelectorAll("[data-dot='lit']");
  expect(lit.length).toBe(Math.round(dots.length / 2));
});

test("wave dots are marked as looping motion", () => {
  const { container } = render(<DotWave variant="loading" />);
  expect(container.querySelectorAll("[data-dot][data-motion]").length).toBe(9);
});

test("the dot grid is a decorative layer", () => {
  const { container } = render(<DotGrid />);
  expect(container.firstElementChild).toHaveAttribute("aria-hidden", "true");
  expect(container.firstElementChild).toHaveAttribute("data-motion");
});

test("chip shows its text", () => {
  render(<Chip tone="needs">Needs you</Chip>);
  expect(screen.getByText("Needs you")).toBeInTheDocument();
});

test("button is a real button and passes props through", () => {
  render(
    <Button variant="danger" disabled>
      Stop
    </Button>,
  );
  const button = screen.getByRole("button", { name: "Stop" });
  expect(button).toBeDisabled();
  expect(button).toHaveAttribute("type", "button");
});
