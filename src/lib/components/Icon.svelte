<script lang="ts">
  export type IconName =
    | 'plus'
    | 'scale'
    | 'search'
    | 'undo'
    | 'redo'
    | 'refresh'
    | 'sun'
    | 'moon'
    | 'chevron-left'
    | 'chevron-right'
    | 'chevron-down'
    | 'check-circle'
    | 'alert-triangle'
    | 'alert-octagon'
    | 'arrows-exchange'
    | 'filter'
    | 'x'
    | 'copy'
    | 'edit'
    | 'trash'
    | 'tag'
    | 'folder'
    | 'user'
    | 'lock'
    | 'calendar'
    | 'command'
    | 'sort-asc'
    | 'sort-desc'
    | 'keyboard'
    | 'link'
    | 'refund'
    | 'split'
    | 'repeat'
    | 'scissors'
    | 'git-branch'
    | 'git-merge'
    | 'terminal'
    | 'external-link';

  let {
    name,
    size = 15,
    class: className = '',
  }: {
    name: IconName;
    size?: number;
    class?: string;
  } = $props();
</script>

<svg
  width={size}
  height={size}
  viewBox="0 0 24 24"
  fill="none"
  stroke="currentColor"
  stroke-width="1.8"
  stroke-linecap="round"
  stroke-linejoin="round"
  class="shrink-0 {className}"
  aria-hidden="true"
>
  {#if name === 'plus'}
    <path d="M12 5v14M5 12h14" />
  {:else if name === 'scale'}
    <path d="M12 3v18M5 7h14M3 14l2-7 2 7a2 2 0 0 1-4 0ZM17 14l2-7 2 7a2 2 0 0 1-4 0ZM8 21h8" />
  {:else if name === 'search'}
    <circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" />
  {:else if name === 'undo'}
    <path d="M9 14 4 9l5-5" /><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />
  {:else if name === 'redo'}
    <path d="m15 14 5-5-5-5" /><path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13" />
  {:else if name === 'refresh'}
    <path d="M21 12a9 9 0 1 1-2.64-6.36L21 8" /><path d="M21 3v5h-5" />
  {:else if name === 'sun'}
    <circle cx="12" cy="12" r="4" /><path
      d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"
    />
  {:else if name === 'moon'}
    <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
  {:else if name === 'chevron-left'}
    <path d="m15 18-6-6 6-6" />
  {:else if name === 'chevron-right'}
    <path d="m9 18 6-6-6-6" />
  {:else if name === 'chevron-down'}
    <path d="m6 9 6 6 6-6" />
  {:else if name === 'check-circle'}
    <circle cx="12" cy="12" r="9" /><path d="m9 12 2 2 4-4" />
  {:else if name === 'alert-triangle'}
    <path
      d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z"
    /><path d="M12 9v4M12 17h.01" />
  {:else if name === 'alert-octagon'}
    <polygon points="7.86 2 16.14 2 22 7.86 22 16.14 16.14 22 7.86 22 2 16.14 2 7.86 7.86 2" /><path
      d="M12 8v4M12 16h.01"
    />
  {:else if name === 'arrows-exchange'}
    <path d="M7 10h14l-4-4M17 14H3l4 4" />
  {:else if name === 'filter'}
    <polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3" />
  {:else if name === 'x'}
    <path d="M18 6 6 18M6 6l12 12" />
  {:else if name === 'copy'}
    <rect x="9" y="9" width="13" height="13" rx="2" /><path
      d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"
    />
  {:else if name === 'edit'}
    <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
  {:else if name === 'trash'}
    <path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6" />
  {:else if name === 'tag'}
    <path d="M12 2H2v10l9.29 9.29a1 1 0 0 0 1.42 0l8.58-8.58a1 1 0 0 0 0-1.42L12 2Z" /><circle
      cx="7"
      cy="7"
      r="1.5"
    />
  {:else if name === 'folder'}
    <path
      d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z"
    />
  {:else if name === 'user'}
    <circle cx="12" cy="8" r="4" /><path d="M20 21a8 8 0 0 0-16 0" />
  {:else if name === 'lock'}
    <rect x="3" y="11" width="18" height="11" rx="2" /><path d="M7 11V7a5 5 0 0 1 10 0v4" />
  {:else if name === 'calendar'}
    <rect x="3" y="4" width="18" height="18" rx="2" /><path d="M16 2v4M8 2v4M3 10h18" />
  {:else if name === 'command'}
    <path
      d="M18 3a3 3 0 0 0-3 3v12a3 3 0 0 0 3 3 3 3 0 0 0 3-3 3 3 0 0 0-3-3H6a3 3 0 0 0-3 3 3 3 0 0 0 3 3 3 3 0 0 0 3-3V6a3 3 0 0 0-3-3 3 3 0 0 0-3 3 3 3 0 0 0 3 3h12a3 3 0 0 0 3-3 3 3 0 0 0-3-3Z"
    />
  {:else if name === 'sort-asc'}
    <path d="M11 5h10M11 9h7M11 13h4M3 17l3 3 3-3M6 18V4" />
  {:else if name === 'sort-desc'}
    <path d="M11 5h4M11 9h7M11 13h10M3 7l3-3 3 3M6 6v14" />
  {:else if name === 'keyboard'}
    <rect x="2" y="5" width="20" height="14" rx="2" /><path
      d="M6 9h.01M10 9h.01M14 9h.01M18 9h.01M6 13h.01M10 13h.01M14 13h.01M18 13h.01M8 16h8"
    />
  {:else if name === 'link'}
    <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" /><path
      d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"
    />
  {:else if name === 'refund'}
    <polyline points="9 14 4 9 9 4" /><path d="M20 20v-7a4 4 0 0 0-4-4H4" />
  {:else if name === 'split'}
    <path d="M16 3h5v5" /><path d="M8 3H3v5" /><path
      d="M12 22v-8.3a4 4 0 0 0-1.172-2.872L3 3"
    /><path d="m15 9 6-6" />
  {:else if name === 'repeat'}
    <path d="m17 2 4 4-4 4" /><path d="M3 11v-1a4 4 0 0 1 4-4h14" /><path d="m7 22-4-4 4-4" /><path
      d="M21 13v1a4 4 0 0 1-4 4H3"
    />
  {:else if name === 'scissors'}
    <circle cx="6" cy="6" r="3" /><circle cx="6" cy="18" r="3" /><path
      d="M20 4 8.12 15.88M14.47 14.48 20 20M8.12 8.12 12 12"
    />
  {:else if name === 'git-branch'}
    <line x1="6" y1="3" x2="6" y2="15" /><circle cx="18" cy="6" r="3" /><circle
      cx="6"
      cy="18"
      r="3"
    /><path d="M18 9a9 9 0 0 1-9 9" />
  {:else if name === 'git-merge'}
    <circle cx="18" cy="18" r="3" /><circle cx="6" cy="6" r="3" /><path d="M6 21V9a9 9 0 0 0 9 9" />
  {:else if name === 'terminal'}
    <polyline points="4 17 10 11 4 5" /><line x1="12" y1="19" x2="20" y2="19" />
  {:else if name === 'external-link'}
    <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" /><polyline
      points="15 3 21 3 21 9"
    /><line x1="10" y1="14" x2="21" y2="3" />
  {/if}
</svg>
