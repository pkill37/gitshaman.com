interface ExplorerIconProps {
  kind?: 'file' | 'folder' | 'folder-open' | 'warning' | 'book' | 'book-closed' | 'graph';
  size?: number;
}

export default function ExplorerIcon({ kind = 'file', size = 16 }: ExplorerIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ flexShrink: 0, verticalAlign: 'middle' }}
    >
      {kind === 'graph' ? (
        <>
          <circle cx="6" cy="6" r="3" />
          <circle cx="18" cy="6" r="3" />
          <circle cx="12" cy="18" r="3" />
          <path d="M9 6h6M7.5 8.6l3 6.8m6-6.8-3 6.8" />
        </>
      ) : kind === 'book-closed' ? (
        <>
          <path d="M5 21a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h15v18H5Z" />
          <path d="M3 17h17M7 3v14" />
        </>
      ) : kind === 'book' ? (
        <>
          <path d="M12 5.5C9 3.5 5.5 3.5 2 4.5v15c3.5-1 7-1 10 1 3-2 6.5-2 10-1v-15c-3.5-1-7-1-10 1Z" />
          <path d="M12 5.5v15" />
        </>
      ) : kind === 'folder' ? (
        <path d="M3 7V5a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />
      ) : kind === 'folder-open' ? (
        <>
          <path d="M3 18V5a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v2" />
          <path d="M3 19 6 10h16l-3 9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
        </>
      ) : kind === 'warning' ? (
        <>
          <path d="m12 3 10 18H2L12 3Z" />
          <path d="M12 9v4m0 4h.01" />
        </>
      ) : (
        <>
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6Z" />
          <path d="M14 2v6h6M8 13h8m-8 4h6" />
        </>
      )}
    </svg>
  );
}
