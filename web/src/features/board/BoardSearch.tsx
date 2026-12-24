import { useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import { CloseIcon, SearchIcon } from "../../components/icons";
import { KeyHint } from "../../components/KeyHint";
import { TagMenu } from "./Tags";
import { tagAtEnd, tagStyle, type TagCount } from "./tagText";

/** At most this many tags in the list under the field: the most used ones. Typing narrows among all of them. */
const LISTED = 50;

/**
 * The board's search field in the top bar, both sizes. Picked tags stand in it as chips. A # lists the board's tags,
 * most used first, narrowing while typing: arrows and Enter, or a tap, pick one. Esc closes the list first, then clears
 * the search, then leaves the field (onLeave).
 */
export function BoardSearch({ inputRef, query, setQuery, tags, setTags, known, onClear, onLeave, phone }: {
  inputRef: RefObject<HTMLInputElement>;
  query: string;
  setQuery: (query: string) => void;
  tags: string[];
  setTags: Dispatch<SetStateAction<string[]>>;
  /** All of the board's tags, most used first. */
  known: TagCount[];
  onClear: () => void;
  onLeave: () => void;
  phone: boolean;
}) {
  const [focused, setFocused] = useState(false);
  const [sel, setSel] = useState(0);
  // Esc closed the list for this text; typing on opens it again.
  const [shut, setShut] = useState<string | null>(null);
  const typing = tagAtEnd(query);
  const starts = focused && typing !== null && shut !== query ? known.filter((k) => k.name.startsWith(typing) && !tags.includes(k.name)) : [];
  // The whole tag typed comes first, so Enter takes that one.
  const options = [...starts.filter((k) => k.name === typing), ...starts.filter((k) => k.name !== typing)].slice(0, LISTED);
  const on = Math.min(sel, options.length - 1);
  const pick = (name: string) => {
    setTags((now) => (now.includes(name) ? now : [...now, name]));
    setQuery(query.replace(/\S*$/, ""));
    setSel(0);
  };
  const held = query || tags.length > 0;
  return (
    <div className="search-box">
      <div className={`search${tags.length ? " has-tags" : ""}`}>
        <SearchIcon className="icon search-icon" />
        {tags.map((g) => (
          <button key={g} className="tag-chip search-tag" style={tagStyle(g)} title={`Stop filtering by ${g}`} aria-label={`Remove tag filter ${g}`}
            onClick={() => setTags((now) => now.filter((x) => x !== g))}>
            #{g} <CloseIcon size={12} />
          </button>
        ))}
        <input ref={inputRef} value={query} placeholder={tags.length ? "Search" : phone ? "Search this board · #tag" : "Search tickets · #tag"}
          aria-label="Search tickets on this board (#tag filters by tag)" aria-keyshortcuts="/"
          role="combobox" aria-autocomplete="list" aria-expanded={options.length > 0} aria-controls={options.length ? "search-tags" : undefined}
          aria-activedescendant={options.length ? `search-tags-${on}` : undefined}
          onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
          onChange={(e) => { setQuery(e.target.value); setSel(0); setShut(null); }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (options.length && ["ArrowDown", "ArrowUp", "Enter", "Escape"].includes(e.key)) {
              e.preventDefault();
              if (e.key === "Enter") pick(options[on].name);
              else if (e.key === "Escape") setShut(query);
              else setSel((on + (e.key === "ArrowDown" ? 1 : options.length - 1)) % options.length);
            } else if (e.key === "Escape") {
              e.preventDefault();
              if (held) onClear();
              else { e.currentTarget.blur(); onLeave(); }
            } else if (e.key === "Backspace" && !query && tags.length) setTags((now) => now.slice(0, -1));
          }} />
        {held ? (
          <button className="search-clear" aria-label="Clear search" title="Clear (Esc)"
            onMouseDown={(e) => e.preventDefault()} onClick={() => { onClear(); inputRef.current?.focus(); }}>
            <CloseIcon size={12} />
          </button>
        ) : <kbd className="search-kbd" aria-hidden>/</kbd>}
        <KeyHint keys="/" />
      </div>
      {options.length > 0 && <TagMenu id="search-tags" label="The board's tags" options={options} on={on} onHover={setSel} onPick={pick} />}
    </div>
  );
}
