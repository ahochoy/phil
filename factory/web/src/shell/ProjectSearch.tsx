import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { useNavigate } from "react-router";
import type { Project } from "../api";
import { isActiveProject } from "../board/model";
import { ProjectIcon } from "../ui/ProjectIcon";
import { useProjects } from "../useProjects";
import styles from "./ProjectSearch.module.css";

const MAX_OPTIONS = 8;

function SearchIcon() {
  return (
    <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </svg>
  );
}

/**
 * Header search over active (not archived) projects. It filters by name in the browser and opens the
 * chosen project's board. Below 700 px it is an icon button that opens the input.
 */
export function ProjectSearch() {
  const navigate = useNavigate();
  const id = useId();
  const listId = `${id}-list`;
  const inputRef = useRef<HTMLInputElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  // Set when Escape closes the narrow-screen field, so focus goes back to the button that opened it.
  const refocusToggle = useRef(false);
  // Loaded again each time the input gains focus (not per keystroke), so the list matches the projects as
  // they are now. A failed load only means search finds nothing until the next focus.
  const { projects: all, reload } = useProjects();
  const projects = all.filter(isActiveProject);
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  // Only matters on a narrow screen, where the input is hidden until the icon button is pressed.
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    if (expanded) inputRef.current?.focus();
    else if (refocusToggle.current) {
      refocusToggle.current = false;
      toggleRef.current?.focus();
    }
  }, [expanded]);

  const needle = query.trim().toLowerCase();
  const matches = projects.filter((p) => p.name.toLowerCase().includes(needle)).slice(0, MAX_OPTIONS);
  const listed = open && matches.length > 0;
  const optionId = (index: number) => `${id}-option-${index}`;

  const close = () => {
    setQuery("");
    setOpen(false);
    setActive(0);
  };
  const choose = (project: Project) => {
    close();
    setExpanded(false);
    navigate(`/projects/${project.id}`);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) {
        setOpen(true);
        return;
      }
      if (matches.length === 0) return;
      const step = event.key === "ArrowDown" ? 1 : -1;
      setActive((current) => (current + step + matches.length) % matches.length);
    } else if (event.key === "Enter") {
      if (listed) {
        event.preventDefault();
        choose(matches[Math.min(active, matches.length - 1)]);
      }
    } else if (event.key === "Escape") {
      close();
      if (expanded) {
        refocusToggle.current = true;
        setExpanded(false);
      }
    }
  };

  return (
    <div className={styles.search}>
      <button ref={toggleRef} type="button" className={expanded ? `${styles.toggle} ${styles.toggleHidden}` : styles.toggle} aria-label="Open project search" aria-expanded={expanded} onClick={() => setExpanded(true)}>
        <SearchIcon />
      </button>
      <div className={expanded ? `${styles.field} ${styles.fieldExpanded}` : styles.field}>
        <SearchIcon />
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-label="Search projects"
          aria-autocomplete="list"
          aria-expanded={listed}
          aria-controls={listed ? listId : undefined}
          aria-activedescendant={listed ? optionId(Math.min(active, matches.length - 1)) : undefined}
          autoComplete="off"
          placeholder="Search active projects"
          className={styles.input}
          value={query}
          onChange={(event) => {
            setQuery(event.currentTarget.value);
            setOpen(true);
            setActive(0);
          }}
          onFocus={() => {
            setOpen(true);
            reload();
          }}
          onBlur={() => {
            setOpen(false);
            setExpanded(false);
          }}
          onKeyDown={onKeyDown}
        />
        {listed && (
          <ul id={listId} role="listbox" aria-label="Active projects" className={styles.list}>
            {matches.map((project, index) => (
              <li
                key={project.id}
                id={optionId(index)}
                role="option"
                aria-selected={index === active}
                className={index === active ? `${styles.option} ${styles.optionActive}` : styles.option}
                // Keep focus in the input so the click lands before the blur closes the list.
                onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={() => setActive(index)}
                onClick={() => choose(project)}
              >
                <ProjectIcon name={project.icon} tone="default" size={14} />
                <span className={styles.name}>{project.name}</span>
              </li>
            ))}
          </ul>
        )}
        {open && needle !== "" && matches.length === 0 && <p className={styles.none}>No active project matches</p>}
      </div>
    </div>
  );
}
