import { createContext } from "react";
import type { TagCount } from "./tagText";

/** All of the shown board's tags, most used first (App.tsx), for "+ tag" fields anywhere on the page. */
export const KnownTags = createContext<TagCount[]>([]);
