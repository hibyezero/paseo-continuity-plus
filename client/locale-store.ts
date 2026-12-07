import { useSyncExternalStore } from "react";
import { resolveLocale, type LanguageSetting, type Locale } from "../shared/i18n";

type Listener = () => void;

let languageSetting: LanguageSetting = "auto";
let hostLocaleGetter: () => string | undefined = () => undefined;
const listeners = new Set<Listener>();

function emit() {
  for (const listener of listeners) listener();
}

export function setHostLocaleGetter(getter: () => string | undefined): void {
  hostLocaleGetter = getter;
  emit();
}

export function setLanguageSetting(next: LanguageSetting): void {
  if (languageSetting === next) return;
  languageSetting = next;
  emit();
}

export function getActiveLocale(): Locale {
  return resolveLocale(languageSetting, hostLocaleGetter());
}

export function subscribeLocale(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetLocaleStore(): void {
  languageSetting = "auto";
  hostLocaleGetter = () => undefined;
  listeners.clear();
}

export function useLocale(): Locale {
  return useSyncExternalStore(subscribeLocale, getActiveLocale, getActiveLocale);
}
