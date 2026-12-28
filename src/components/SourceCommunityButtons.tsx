import type { ReactNode } from 'react';
import {
  DISCORD_URL,
  SITE_NAME,
  SOURCE_REPOSITORY_URL,
  formatCompactCount,
  getDiscordServerMemberCount,
  getSourceRepositoryStars,
} from '@/lib/site';

interface HeaderCountButtonProps {
  href: string;
  /** Complete accessible name, including the count when known. */
  label: string;
  title: string;
  icon: ReactNode;
  /** Short verb shown inside the button (Star, Join). */
  action: string;
  count?: number;
  /** Service accent applied to the pill (`discord`), gold by default. */
  variant?: 'github' | 'discord';
}

/** GitHub-style pill: icon, action, and a count badge that matches across services. */
function HeaderCountButton({
  href,
  label,
  title,
  icon,
  action,
  count,
  variant = 'github',
}: HeaderCountButtonProps) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className={`shaman-count-button shaman-count-button--${variant}`}
      aria-label={label}
      title={title}
    >
      {icon}
      <span className="shaman-count-button-label">{action}</span>
      {typeof count === 'number' ? (
        <span className="shaman-count-button-count" aria-hidden="true">
          {formatCompactCount(count)}
        </span>
      ) : (
        <span
          className="shaman-count-button-count shaman-count-button-count--empty"
          aria-hidden="true"
        />
      )}
    </a>
  );
}

function GitHubMark() {
  return (
    <svg
      className="shaman-count-button-icon shaman-count-button-icon--github"
      viewBox="0 0 16 16"
      width={16}
      height={16}
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8" />
    </svg>
  );
}

function DiscordMark() {
  return (
    <svg
      className="shaman-count-button-icon shaman-count-button-icon--discord"
      viewBox="0 0 127.14 96.36"
      width={18}
      height={14}
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M107.7,8.07A105.15,105.15,0,0,0,81.47,0a72.06,72.06,0,0,0-3.36,6.83A97.68,97.68,0,0,0,49,6.83,72.37,72.37,0,0,0,45.64,0,105.89,105.89,0,0,0,19.39,8.09C2.79,32.65-1.71,56.6.54,80.21h0A105.73,105.73,0,0,0,32.71,96.36,77.7,77.7,0,0,0,39.6,85.25a68.42,68.42,0,0,1-10.85-5.18c.91-.66,1.8-1.34,2.66-2a75.57,75.57,0,0,0,64.32,0c.87.71,1.76,1.39,2.66,2a68.68,68.68,0,0,1-10.87,5.19,77,77,0,0,0,6.89,11.1A105.25,105.25,0,0,0,126.6,80.22h0C129.24,52.84,122.09,29.11,107.7,8.07ZM42.45,65.69C36.18,65.69,31,60,31,53s5-12.74,11.43-12.74S54,46,53.89,53,48.84,65.69,42.45,65.69Zm42.24,0C78.41,65.69,73.25,60,73.25,53s5-12.74,11.44-12.74S96.23,46,96.12,53,91.08,65.69,84.69,65.69Z" />
    </svg>
  );
}

/**
 * Brand-bar buttons for the project's GitHub repository and Discord server.
 * Both counts are build-time snapshots (the site is statically exported) and are
 * omitted when the API is unreachable.
 */
export async function SourceStarButton() {
  const stars = await getSourceRepositoryStars();
  return (
    <HeaderCountButton
      href={SOURCE_REPOSITORY_URL}
      label={typeof stars === 'number' ? `Star on GitHub (${stars} stars)` : 'Star on GitHub'}
      title={`Star ${SITE_NAME} on GitHub`}
      icon={<GitHubMark />}
      action="Star"
      count={stars ?? undefined}
    />
  );
}

export async function DiscordServerButton() {
  const members = await getDiscordServerMemberCount();
  return (
    <HeaderCountButton
      href={DISCORD_URL}
      label={
        typeof members === 'number' ? `Join our Discord (${members} members)` : 'Join our Discord'
      }
      title={`Join the ${SITE_NAME} Discord server`}
      icon={<DiscordMark />}
      action="Join"
      variant="discord"
      count={members ?? undefined}
    />
  );
}

/** Rendered while counts load and whenever the GitHub or Discord API is unreachable. */
export function SourceStarButtonFallback() {
  return (
    <HeaderCountButton
      href={SOURCE_REPOSITORY_URL}
      label="Star on GitHub"
      title={`Star ${SITE_NAME} on GitHub`}
      icon={<GitHubMark />}
      action="Star"
    />
  );
}

export function DiscordServerButtonFallback() {
  return (
    <HeaderCountButton
      href={DISCORD_URL}
      label="Join our Discord"
      title={`Join the ${SITE_NAME} Discord server`}
      icon={<DiscordMark />}
      action="Join"
      variant="discord"
    />
  );
}
