import type { Metadata } from "next";
import SetPasswordScreen from "@/components/SetPasswordScreen";

export const metadata: Metadata = {
  title: "Choose your password · LedgerFlow",
  referrer: "no-referrer",
  robots: { index: false, follow: false },
};

export default function SetPasswordPage() {
  return <SetPasswordScreen />;
}
