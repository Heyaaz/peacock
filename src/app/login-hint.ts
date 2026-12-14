import { createContext } from "react";

export interface LoginHint {
  needsSignIn: boolean;
  openLogin?: () => void;
}

export const LoginHintContext = createContext<LoginHint>({ needsSignIn: false });
