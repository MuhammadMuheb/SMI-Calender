import { createContext, useContext, useState, useCallback, useMemo, useEffect, type ReactNode } from 'react';
import translations, { type Lang } from '@/i18n/translations';
import { doc, updateDoc } from 'firebase/firestore';
import { db } from '@/lib/firebase';

interface LanguageContextValue {
  lang: Lang;
  setLang: (lang: Lang) => void;
  t: (key: string, params?: Record<string, string | number>) => string;
}

const LanguageContext = createContext<LanguageContextValue | null>(null);

const STORAGE_KEY = 'smi_lang';

export function LanguageProvider({ children, userId }: { children: ReactNode; userId?: string; username?: string }) {
  const [lang, setLangState] = useState<Lang>(() => {
    try { return localStorage.getItem(STORAGE_KEY) === 'it' ? 'it' : 'en'; }
    catch { return 'en'; }
  });

  useEffect(() => { document.documentElement.lang = lang; }, [lang]);

  const setLang = useCallback((newLang: Lang) => {
    setLangState(newLang);
    try { localStorage.setItem(STORAGE_KEY, newLang); } catch { /* Keep the preference in memory. */ }
    // Profiles use the canonical Firebase Auth UID after migration.
    if (userId) {
      const userRef = doc(db, 'users', userId);
      updateDoc(userRef, { lang: newLang }).catch((err) => {
        console.warn('Failed to update language preference:', err);
      });
    }
  }, [userId]);

  const t = useCallback((key: string, params?: Record<string, string | number>): string => {
    const lookup = Object.keys(translations.en).find(k => translations.en[k].toLowerCase() === key.trim().toLowerCase()) ?? key;
    let str = translations[lang][lookup] || translations.en[lookup] || key;
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        str = str.replace(`{${k}}`, String(v));
      }
    }
    return str;
  }, [lang]);

  const value = useMemo(() => ({ lang, setLang, t }), [lang, setLang, t]);

  return <LanguageContext.Provider value={value}>{children}</LanguageContext.Provider>;
}

export function useLang(): LanguageContextValue {
  const ctx = useContext(LanguageContext);
  if (!ctx) throw new Error('useLang must be used inside LanguageProvider');
  return ctx;
}

export function useText() {
  const ctx = useContext(LanguageContext);
  return (value: ReactNode): ReactNode => typeof value === 'string' ? (ctx?.t(value) ?? value) : value;
}
export function TranslatedText({ text }: { text: string }) {
  const translate = useText();
  return <>{translate(text)}</>;
}
