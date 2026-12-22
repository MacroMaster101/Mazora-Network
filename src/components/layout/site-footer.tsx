import Link from "@/components/ui/app-link";
import { accountNavFor, accountNavGuest, footerNav, legalNav, site } from "@/lib/site";
import { getSession, isStaff } from "@/lib/auth";
import { Logo } from "./logo";
import { Icon } from "@/components/shared/icon";
import { CopyIpButton } from "@/components/shared/copy-ip-button";
import { getServerAddresses } from "@/lib/data/site-settings";
import { CookieSettingsLink } from "@/components/shared/cookie-settings-link";
import { SupportEmailLink } from "@/components/shared/support-email-line";
import { supportEmail } from "@/lib/support-contact";
import { SiteGuide } from "@/components/shared/site-guide";
import { getSiteGuideSeen } from "@/lib/data/site-guide";

export async function SiteFooter() {
  // SiteHeader already resolves getSession on every route and it's memoised per
  // request, so running these together costs no extra round trip to the auth
  // server. getSiteGuideSeen fails closed ("seen") on any error and returns
  // true with no session, so it's safe to call for guests too.
  const [addresses, session, guideSeen] = await Promise.all([
    getServerAddresses(),
    getSession(),
    getSiteGuideSeen(),
  ]);
  const year = new Date().getFullYear();
  const accountLinks = session ? accountNavFor(isStaff(session.role)) : accountNavGuest;
  // guideSeen is only used below, when a session exists.
  return (
    <footer className="site-footer">
      <div className="shell grid grid-cols-2 gap-x-8 gap-y-10 py-14 sm:py-16 lg:grid-cols-[1.4fr_repeat(4,1fr)] lg:gap-x-10">
        <div className="col-span-2 mx-auto max-w-xs text-center lg:col-span-1 lg:mx-0 lg:text-left">
          <div className="flex justify-center">
            <Logo height={96} className="footer-brand-logo" />
          </div>
          <p className="mt-4 text-sm leading-relaxed text-muted">{site.description}</p>
          <div className="mt-5 space-y-2">
            <p className="text-xs uppercase tracking-widest text-muted">Java IP</p>
            <CopyIpButton ip={addresses.javaIp} variant="inline" className="footer-ip-chip" />
          </div>
          {supportEmail && (
            <div className="mt-5 space-y-2">
              <p className="text-xs uppercase tracking-widest text-muted">Support email</p>
              <p className="text-sm"><SupportEmailLink /></p>
            </div>
          )}
          <div className="mt-5 flex justify-center gap-2 lg:justify-start">
            {site.socials.map((s) => (
              <a
                key={s.label}
                href={s.href}
                target="_blank"
                rel="noreferrer"
                /*
                  Not just `s.label`. The header and footer already carry a
                  "Discord" link pointing at the internal /discord page, so a
                  bare "Discord" here gave two links the same accessible name
                  and different destinations — which is the axe
                  "identical-links-same-purpose" finding. Naming the network
                  makes the off-site link distinct and reads better anyway.
                */
                aria-label={`${site.name} on ${s.label}`}
                className="footer-social grid h-9 w-9 place-items-center rounded-lg border border-line-strong text-muted transition-colors hover:border-accent/50 hover:text-accent-bright"
              >
                <Icon name={s.icon} size={17} />
              </a>
            ))}
          </div>
        </div>

        {[...Object.entries(footerNav), ["Account", accountLinks] as const].map(([heading, links]) => (
            <div key={heading} className="text-center lg:text-left">
              <h3 className="mb-3 text-sm font-semibold">{heading}</h3>
              <ul className="space-y-2">
                {links.map((l) => (
                  <li key={l.label}>
                    <Link href={l.href} className="text-sm text-muted transition-colors hover:text-ink">
                      {l.label}
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
        ))}
      </div>

      <div>
        <div className="site-footer-legal shell flex flex-col items-center gap-3 py-6 text-center text-sm text-muted sm:flex-row sm:justify-between sm:text-left">
          <span>
            © {year} {site.name}
          </span>
          <nav aria-label="Legal" className="flex w-full flex-wrap items-center justify-center gap-x-5 gap-y-2 sm:w-auto sm:justify-end">
            {legalNav.map((l) => (
              <Link key={l.label} href={l.href} className="hover:text-ink">
                {l.label}
              </Link>
            ))}
            <CookieSettingsLink className="hover:text-ink" />
          </nav>
        </div>
      </div>
      {session && (
        // key={session.username}: re-mounts the guide if the signed-in user changes
        // on this footer instance, so the once-per-mount auto-open check reruns.
        <SiteGuide
          key={session.username}
          autoOpen={!guideSeen}
          username={session.username}
          displayName={session.displayName}
          avatarUrl={session.avatarUrl}
          addresses={addresses}
        />
      )}
    </footer>
  );
}
