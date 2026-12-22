import { Mail } from "lucide-react";
import { supportEmail, supportRequestMailto } from "@/lib/support-contact";

/** The support address as a link, for use inside a sentence. Renders nothing when none is set. */
export function SupportEmailLink({
  before = "",
  after = "",
  className = "font-semibold text-accent-bright hover:underline",
}: {
  /** Text around the address, hidden along with it. */
  before?: string;
  after?: string;
  className?: string;
}) {
  if (!supportEmail) return null;
  return (
    <>
      {before}
      <a href={supportRequestMailto(supportEmail)} className={`[overflow-wrap:anywhere] ${className}`}>
        {supportEmail}
      </a>
      {after}
    </>
  );
}

/** The way to reach staff without Discord, on a line of its own. Hidden when no support address is set. */
export function SupportEmailLine({ lead = "Can't use Discord?", className = "" }: { lead?: string; className?: string }) {
  if (!supportEmail) return null;
  return (
    <p className={`text-center text-sm font-medium leading-relaxed text-muted ${className}`}>
      <Mail size={15} aria-hidden="true" className="mr-1.5 inline-block align-[-2px]" />
      {lead} Email <SupportEmailLink className="font-bold text-accent-bright underline underline-offset-2" />
    </p>
  );
}
