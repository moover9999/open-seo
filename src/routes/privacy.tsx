import { createFileRoute } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { pageHead } from "@/client/lib/pageHead";

export const Route = createFileRoute("/privacy")({
  head: () => pageHead("Privacy policy"),
  component: PrivacyPage,
});

const CONTACT_EMAIL = "temkinkin6@gmail.com";

/**
 * Public privacy policy for Torch Labs' self-hosted OpenSEO at
 * seo.trytorchlabs.com. Google requires an app's privacy policy link before
 * its OAuth app can leave "Testing", whose refresh tokens expire after 7 days
 * and so drop the Search Console connection every week. This page is that
 * link, so it needs no sign-in. The hosted openseo.so policy does not cover
 * self-hosted copies (it says so in its Google section).
 */
function PrivacyPage() {
  return (
    <main className="mx-auto max-w-2xl px-4 py-14 text-[15px] leading-relaxed text-foreground">
      <h1 className="text-2xl font-semibold">OpenSEO privacy policy</h1>
      <p className="mt-1 text-sm text-muted-foreground">
        Last updated 16 December 2026
      </p>

      <P>
        OpenSEO at seo.trytorchlabs.com is Torch Labs' own copy of the
        open-source OpenSEO app. Torch Labs uses it for search engine
        optimisation (SEO) research on its own websites. This page explains what
        it does with your data, including data from your Google account if you
        connect Google Search Console or Google Analytics.
      </P>

      <H2>What OpenSEO stores</H2>
      <P>
        Your account: the name and email address you sign in with. Your work:
        the projects, saved keywords, reports and settings you create. OpenSEO
        keeps this in its database on a server run by Torch Labs.
      </P>

      <H2>Google Search Console and Google Analytics</H2>
      <P>
        If you connect Google, OpenSEO asks Google for three read-only
        permissions:
      </P>
      <ul className="mt-3 list-disc space-y-1 pl-6">
        <li>
          <Code>webmasters.readonly</Code>: search performance for the sites you
          choose (queries, pages, clicks, impressions and positions) and URL
          inspection results.
        </li>
        <li>
          <Code>analytics.readonly</Code>: report data and settings for the
          Google Analytics property you choose.
        </li>
        <li>
          <Code>userinfo.email</Code>: the email address of the Google account,
          so OpenSEO can show which account is connected.
        </li>
      </ul>
      <P>
        OpenSEO cannot change anything in your Google account. It uses this
        access only to show connection status and to answer the reports and
        questions you ask for, in the app or through an AI assistant you connect
        to it (such as Claude). When you ask through an AI assistant, the answer
        goes back to that assistant, and that assistant's own privacy terms then
        apply. If you use OpenSEO's built-in AI assistant, the data needed for
        your question is sent to the AI model provider configured on this
        server, only to write your answer.
      </P>
      <P>
        OpenSEO stores the tokens Google issues for your account, the account's
        email address and the site or property you selected, so it can keep
        fetching data while you stay connected. Reports and chats you save can
        contain data from Google.
      </P>
      <P>
        OpenSEO's use and transfer to any other app of information received from
        Google APIs will adhere to the{" "}
        <A href="https://developers.google.com/terms/api-services-user-data-policy">
          Google API Services User Data Policy
        </A>
        , including the Limited Use requirements. Data from your Google account
        is not sold, not used for advertising, not used to train AI models, and
        not shared with anyone except as described here.
      </P>

      <H2>Disconnecting and deleting</H2>
      <P>
        Disconnecting Google in OpenSEO (project settings, Integrations) removes
        the connection. To end OpenSEO's access completely, remove it at{" "}
        <A href="https://myaccount.google.com/permissions">
          myaccount.google.com/permissions
        </A>
        . To have your account and the data saved with it deleted, email us.
      </P>

      <H2>Contact</H2>
      <P>
        Questions or requests about your data:{" "}
        <A href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</A>.
      </P>
    </main>
  );
}

function H2({ children }: { children: ReactNode }) {
  return <h2 className="mt-8 text-lg font-semibold">{children}</h2>;
}

function P({ children }: { children: ReactNode }) {
  return <p className="mt-3">{children}</p>;
}

function Code({ children }: { children: ReactNode }) {
  return <code className="text-[0.95em]">{children}</code>;
}

function A({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} className="underline underline-offset-2">
      {children}
    </a>
  );
}
