import { createContext, useContext, useLayoutEffect, type ReactNode } from "react";
import { ChevronLeftIcon } from "../components/icons";

// A detail page supplies its name to the shell. Back follows the same stack as the phone gesture.
export const PhoneDetail = createContext<((title: string | null) => void) | null>(null);

export function usePhoneDetail(title?: string) {
  const show = useContext(PhoneDetail);
  useLayoutEffect(() => {
    if (!show || !title) return;
    show(title);
    return () => show(null);
  }, [show, title]);
  return !!show;
}

export function PhonePage({ title, board, children }: { title: string; board?: string; children?: ReactNode }) {
  return <>
    <button className="icon-btn" type="button" aria-label="Back" onClick={() => history.back()}><ChevronLeftIcon size={20} aria-hidden /></button>
    <span className="phone-title"><b>{title}</b>{board && <small>{board}</small>}</span>
    {children}
  </>;
}
