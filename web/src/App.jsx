import React, { useCallback, useId, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { DndContext, KeyboardSensor, PointerSensor, closestCenter, useSensor, useSensors } from '@dnd-kit/core';
import { SortableContext, arrayMove, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { Toaster, toast } from 'sonner';
import { createPortal } from 'react-dom';
import ScheduleModal from './ScheduleModal';
import ApiKeysModal from './ApiKeysModal';
import PublicAurora from './PublicAurora';
import { readApiResponse } from './apiResponse.mjs';

const brandTitle = document.querySelector('meta[name="stream-brand-title"]')?.content || 'Chomirack';
document.title = `Stream Deck · ${brandTitle}`;
const TIMEOUT_MS = 65000;
const publicId = document.querySelector('meta[name="stream-public-id"]')?.content || null;
const apiPrefix = publicId
  ? window.location.pathname.slice(0, -publicId.length)
  : window.location.pathname.replace(/[^/]*$/, '');
const apiRoute = route => `${apiPrefix.replace(/\/$/, '')}${route}`;
const workerIdFromHash = () => {
  const match = /^#\/([A-Za-z0-9_-]{1,32})$/.exec(window.location.hash)
    || /^#\/worker\/([A-Za-z0-9_-]{1,32})$/.exec(window.location.hash)
    || /^#worker-([A-Za-z0-9_-]{1,32})$/.exec(window.location.hash);
  return match?.[1] || null;
};
const fmt = seconds => {
  if (!Number.isFinite(seconds)) return '—:—';
  const n = Math.max(0, Math.floor(seconds));
  const h = Math.floor(n / 3600), m = Math.floor((n % 3600) / 60), s = n % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`;
};

async function api(answer, route, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(apiRoute(route), { ...options, signal: controller.signal,
      headers: { ...(answer ? { Authorization: `Bearer ${answer}` } : {}),
        ...(options.body ? { 'Content-Type': 'application/json' } : {}) } });
    return await readApiResponse(response);
  } finally { clearTimeout(timer); }
}

function Icon({ name, size = 17 }) {
  const paths = {
    play: <path d="m8 5 11 7-11 7V5Z" />,
    pause: <><rect x="6" y="5" width="4" height="14" rx="1" /><rect x="14" y="5" width="4" height="14" rx="1" /></>,
    stop: <rect x="5" y="5" width="14" height="14" rx="2" />,
    skip: <><path d="m5 5 10 7-10 7V5Z" /><path d="M18 5v14" /></>,
    audio: <><path d="M4 9v6h4l5 4V5L8 9H4Z" /><path d="M17 9a4 4 0 0 1 0 6" /></>,
    move: <><path d="M4 7h15m-4-4 4 4-4 4M20 17H5m4-4-4 4 4 4" /></>,
    info: <><circle cx="12" cy="12" r="9" /><path d="M12 11v5m0-8h.01" /></>,
    edit: <><path d="m4 17-.5 3.5L7 20l11-11-3-3L4 17Z" /><path d="m13 8 3 3" /></>,
    clock: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>,
    settings: <><path d="m10 3-1 3-3 1-3-1-2 4 2 2v3l-2 2 2 4 3-1 3 1 1 3h4l1-3 3-1 3 1 2-4-2-2v-3l2-2-2-4-3 1-3-1-1-3Z" /><circle cx="12" cy="12" r="3" /></>,
    plus: <path d="M12 5v14M5 12h14" />,
    search: <><circle cx="10.8" cy="10.8" r="6.8" /><path d="m16 16 5 5" /></>,
    top: <><path d="M5 4h14M12 20V8m-5 5 5-5 5 5" /></>,
    refresh: <><path d="M20 7v5h-5M4 17v-5h5" /><path d="M5.6 9A7 7 0 0 1 18 7l2 5M4 12l2 5a7 7 0 0 0 12.4-2" /></>
  };
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">{paths[name]}</svg>;
}

function SortableQueueItem({ item, index, canControl, onRemove, onTop, isFirst, publicView = false }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: item.id, disabled: !canControl });
  return <div ref={setNodeRef} className={`queue-item ${isDragging ? 'dragging' : ''}`}
    style={{ transform: CSS.Transform.toString(transform), transition }}>
    <button type="button" className="drag-handle" title="Drag to reorder" aria-label={`Reorder ${item.title}`}
      disabled={!canControl} {...attributes} {...listeners}>⠿</button>
    <span className="queue-index">{String(index + 1).padStart(2, '0')}</span>
    {publicView ? <PublicArtwork item={item} queue /> : item.thumbnail && <img className="queue-thumb" src={item.thumbnail} alt="" loading="lazy" referrerPolicy="no-referrer"
      onError={event => { event.currentTarget.style.display = 'none'; }} />}
    <div className="queue-copy"><strong>{publicView ? item.presenceTitle || item.contentTitle || item.title : item.title}</strong><small>{publicView && item.sourceKind ? `${sourceLabel(item.sourceKind)} · ` : ''}{item.isLive ? 'Live' : item.durationSec ? fmt(item.durationSec) : 'Video'}</small></div>
    <div className="queue-actions">
      <button type="button" className="queue-top" aria-label={`Move ${item.title} to top of queue`}
        title="Move to top" disabled={!canControl || isFirst} onClick={() => onTop(item.id)}><Icon name="top" size={17} /></button>
      <button type="button" className="queue-remove" aria-label={`Remove ${item.title} from queue`}
        title="Remove from queue" disabled={!canControl} onClick={() => onRemove(item.id)}>×</button>
    </div>
  </div>;
}

const channelKey = channel => `${channel.guildId}:${channel.id}`;

function ChannelMemberAvatar({ member }) {
  const [failedUrl, setFailedUrl] = useState(null);
  const name = member.displayName || 'Member';
  return <span className="channel-member-avatar" title={name} aria-hidden="true">
    {name.slice(0, 1).toUpperCase()}
    {member.avatarUrl && failedUrl !== member.avatarUrl && <img src={member.avatarUrl} alt="" loading="lazy" referrerPolicy="no-referrer" onError={() => setFailedUrl(member.avatarUrl)} />}
  </span>;
}

function ChannelMembers({ channel }) {
  const members = Array.isArray(channel.members) ? channel.members.slice(0, 8) : [];
  const count = Math.max(members.length, Number(channel.memberCount) || 0);
  if (!count) return null;
  const overflow = count - members.length;
  return <span className="channel-members" role="img" aria-label={`${count} ${count === 1 ? 'member' : 'members'} in channel${members.length ? `: ${members.map(member => member.displayName || 'Member').join(', ')}` : ''}${overflow && members.length ? ` and ${overflow} more` : ''}`}>
    {members.map(member => <ChannelMemberAvatar key={member.id} member={member} />)}
    {overflow > 0 && <span className="channel-member-overflow" aria-hidden="true">+{overflow}</span>}
  </span>;
}

function ChannelPicker({ workerId, channels, selected, onSelect, disabled, onRefresh }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const root = useRef(null), search = useRef(null), trigger = useRef(null), options = useRef(null);
  const listId = useId();
  const unique = [...new Map(channels.map(channel => [channelKey(channel), channel])).values()];
  const chosen = unique.find(channel => channelKey(channel) === selected);
  const occupied = [];
  const groups = new Map();
  unique.filter(channel => `${channel.guildName || channel.guildId} ${channel.name}`.toLowerCase().includes(query.trim().toLowerCase()))
    .sort((a, b) => (a.guildName || a.guildId).localeCompare(b.guildName || b.guildId) || a.guildId.localeCompare(b.guildId) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
    .forEach(channel => {
      if ((Array.isArray(channel.members) && channel.members.length) || Number(channel.memberCount) > 0) { occupied.push(channel); return; }
      if (!groups.has(channel.guildId)) groups.set(channel.guildId, []);
      groups.get(channel.guildId).push(channel);
    });
  const sections = [
    ...(occupied.length ? [{ key: 'occupied', label: 'People in voice', channels: occupied, showServer: true }] : []),
    ...[...groups].map(([guildId, group]) => ({ key: `guild-${guildId}`, label: group[0].guildName || guildId, channels: group }))
  ];
  const matches = sections.flatMap(section => section.channels);
  const activeIndex = Math.min(active, Math.max(0, matches.length - 1));
  useEffect(() => {
    if (!open) return;
    search.current?.focus();
    const dismiss = event => { if (!root.current?.contains(event.target)) setOpen(false); };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('focusin', dismiss);
    return () => { document.removeEventListener('pointerdown', dismiss); document.removeEventListener('focusin', dismiss); };
  }, [open]);
  useEffect(() => { if (open) options.current?.querySelector(`[data-index="${activeIndex}"]`)?.scrollIntoView({ block: 'nearest' }); }, [open, activeIndex, query, matches.length]);
  const choose = channel => { onSelect(channelKey(channel)); setOpen(false); setQuery(''); trigger.current?.focus(); };
  const onKeyDown = event => {
    if (!open) {
      if (!disabled && event.target === trigger.current && event.key === 'ArrowDown') { event.preventDefault(); setQuery(''); setActive(0); setOpen(true); }
      return;
    }
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setOpen(false); trigger.current?.focus(); return; }
    if (event.target !== search.current) return;
    if (event.key === 'Home' || event.key === 'End') { event.preventDefault(); setActive(event.key === 'Home' ? 0 : Math.max(0, matches.length - 1)); }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault(); setActive(Math.max(0, Math.min(matches.length - 1, activeIndex + (event.key === 'ArrowDown' ? 1 : -1))));
    }
    if (event.key === 'Enter') { event.preventDefault(); if (matches[activeIndex]) choose(matches[activeIndex]); }
  };
  const refreshChannels = async () => { setRefreshing(true); try { await onRefresh(); } finally { setRefreshing(false); } };
  let offset = 0;
  return <div className="channel-picker" ref={root} onKeyDown={onKeyDown}>
    <button ref={trigger} type="button" className="channel-picker-trigger" aria-label={`Destination voice channel for ${workerId}`}
      aria-expanded={open} aria-haspopup="listbox" aria-controls={open ? listId : undefined} disabled={disabled}
      onClick={() => { setOpen(value => !value); setQuery(''); setActive(0); }}>
      <span className="channel-picker-label"><strong>{chosen ? `# ${chosen.name}` : 'Select a channel'}</strong>{chosen && <small>{chosen.guildName || chosen.guildId}</small>}</span><span className="channel-picker-chevron">⌄</span>
    </button>
    {open && <div className="channel-picker-menu">
      <div className="channel-picker-search-row"><input ref={search} className="channel-picker-search" value={query} placeholder="Search servers or channels…"
        role="combobox" aria-expanded="true" aria-controls={listId} aria-autocomplete="list"
        aria-activedescendant={matches.length ? `${listId}-${activeIndex}` : undefined}
        aria-label="Search voice channels" onChange={event => { setQuery(event.target.value); setActive(0); }} />
        {query && <button type="button" className="channel-picker-clear" aria-label="Clear channel search" onClick={() => { setQuery(''); setActive(0); search.current?.focus(); }}>×</button>}
        {onRefresh && <button type="button" className="channel-picker-clear" aria-label="Refresh worker channels" disabled={refreshing} onClick={refreshChannels}><Icon name="refresh" /></button>}
      </div>
      <div ref={options} id={listId} className="channel-picker-options" role="listbox" aria-label="Voice channels" aria-busy={refreshing}>
        {sections.map(section => { const start = offset; offset += section.channels.length; return <div key={section.key} role="group" aria-label={section.label}>
          <div className="channel-picker-group">{section.label}</div>
          {section.channels.map((channel, index) => <button type="button" role="option" tabIndex={-1} id={`${listId}-${start + index}`} data-index={start + index}
            aria-selected={selected === channelKey(channel)} key={channelKey(channel)} onClick={() => choose(channel)}
            className={`channel-picker-option ${activeIndex === start + index ? 'keyboard-active' : ''}`}><span># {channel.name}</span>{section.showServer && <small>{channel.guildName || channel.guildId}</small>}<ChannelMembers channel={channel} /></button>)}
        </div>; })}
        {!matches.length && <div className="channel-picker-empty">{unique.length ? 'No matching channels' : 'No channels available. Refresh or use server / channel IDs.'}</div>}
      </div>
    </div>}
  </div>;
}

const videoResolutions = [
  [720, '720p (HD)'], [1080, '1080p (Full HD)'], [1440, '1440p (QHD)'], [2160, '4K (UHD)'],
];
const videoBitrates = [2000, 4000, 6000, 8000, 12000, 16000, 20000, 30000];
const bitrateLabel = value => `${value / 1000} Mbps`;

function WorkerSettings({ worker, action, busy }) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [previewPending, setPreviewPending] = useState(null);
  const [qualityOverride, setQualityOverride] = useState(null);
  const qualitySaving = useRef(false);
  const reportedHeight = worker.videoQuality?.height ?? 1080;
  const reportedBitrate = worker.videoQuality?.bitrateKbps ?? 4000;
  const quality = qualityOverride || { height: reportedHeight, bitrateKbps: reportedBitrate };
  useEffect(() => {
    if (!qualitySaving.current && qualityOverride?.height === reportedHeight
      && qualityOverride?.bitrateKbps === reportedBitrate) setQualityOverride(null);
  }, [reportedHeight, reportedBitrate, qualityOverride]);
  useEffect(() => {
    if (!qualityOverride || pending) return;
    // Keep late polling responses from undoing an accepted selection, but always
    // return to worker-reported truth if it restarts or changes elsewhere.
    const timer = setTimeout(() => setQualityOverride(null), 15000);
    return () => clearTimeout(timer);
  }, [qualityOverride, pending]);
  const queueLimit = Number.isInteger(worker.queueLimit) ? worker.queueLimit : 100;
  const [limitDraft, setLimitDraft] = useState(String(queueLimit));
  const [limitDirty, setLimitDirty] = useState(false);
  const limitSaving = useRef(false);
  const queueGapSeconds = Number.isInteger(worker.queueGapSeconds) ? worker.queueGapSeconds : 15;
  const [gapDraft, setGapDraft] = useState(String(queueGapSeconds));
  const [gapDirty, setGapDirty] = useState(false);
  const gapSaving = useRef(false);
  const [position, setPosition] = useState({ top: 0, left: 0 });
  const trigger = useRef(null);
  const panel = useRef(null);
  const switchRef = useRef(null);
  const enabled = worker.deriveNicknameFromContent === true;
  const voiceStatusEnabled = worker.deriveVoiceChannelStatus === true;
  const previewEnabled = previewPending?.aware ?? (worker.contentAwareImagePreview === true);
  const snapshotEnabled = previewPending?.snapshot ?? (worker.contentSnapshotPreview === true);
  const disabled = !worker.online || busy || pending;
  const panelId = `settings-${worker.id}`;
  useEffect(() => {
    if (!limitDirty) setLimitDraft(String(queueLimit));
  }, [queueLimit, limitDirty]);
  useEffect(() => {
    if (!gapDirty) setGapDraft(String(queueGapSeconds));
  }, [queueGapSeconds, gapDirty]);
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const anchor = trigger.current.getBoundingClientRect();
      const width = Math.min(320, window.innerWidth - 24);
      const height = panel.current?.offsetHeight || 180;
      setPosition({ left: Math.max(12, Math.min(anchor.right - width, window.innerWidth - width - 12)),
        top: Math.max(12, anchor.bottom + height + 8 <= window.innerHeight - 12 ? anchor.bottom + 8 : anchor.top - height - 8) });
    };
    const outside = event => {
      if (!trigger.current.contains(event.target) && !panel.current?.contains(event.target)) setOpen(false);
    };
    const keydown = event => {
      if (event.key === 'Escape') { event.preventDefault(); setOpen(false); trigger.current.focus(); }
    };
    const focusOutside = event => {
      if (!trigger.current.contains(event.target) && !panel.current?.contains(event.target)) setOpen(false);
    };
    place();
    (switchRef.current?.disabled ? panel.current : switchRef.current)?.focus();
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', keydown);
    document.addEventListener('focusin', focusOutside);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', keydown);
      document.removeEventListener('focusin', focusOutside);
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open]);
  const toggle = async (operation, nextEnabled) => {
    if (disabled) return;
    setPending(true);
    try { await action(worker.id, operation, { enabled: nextEnabled }); }
    finally { setPending(false); }
  };
  const togglePreview = async kind => {
    if (disabled) return;
    const next = kind === 'aware'
      ? { aware: !previewEnabled, snapshot: previewEnabled ? snapshotEnabled : false }
      : { aware: snapshotEnabled ? previewEnabled : false, snapshot: !snapshotEnabled };
    setPreviewPending(next);
    setPending(true);
    try { await action(worker.id, 'set-content-preview', { enabled: next.aware, snapshotEnabled: next.snapshot }); }
    finally { setPreviewPending(null); setPending(false); }
  };
  const changeQuality = async (field, value) => {
    if (disabled || qualitySaving.current) return;
    const next = { ...quality, [field]: Number(value) };
    qualitySaving.current = true;
    setQualityOverride(next);
    setPending(true);
    try {
      const result = await action(worker.id, 'set-video-quality', next);
      setQualityOverride(result ? (result.videoQuality || next) : null);
    } finally { qualitySaving.current = false; setPending(false); }
  };
  const saveQueueLimit = async event => {
    event.preventDefault();
    if (disabled || limitSaving.current) return;
    const limit = Number(limitDraft);
    if (!/^\d+$/.test(limitDraft) || !Number.isInteger(limit) || limit < 1 || limit > 1000) {
      toast.error('Queue limit must be a whole number from 1 to 1000.');
      return;
    }
    limitSaving.current = true;
    setPending(true);
    try {
      const result = await action(worker.id, 'set-queue-limit', { limit });
      if (result) { setLimitDraft(String(limit)); setLimitDirty(false); }
    } finally { limitSaving.current = false; setPending(false); }
  };
  const saveQueueGap = async event => {
    event.preventDefault();
    if (disabled || gapSaving.current) return;
    const seconds = Number(gapDraft);
    if (!/^\d+$/.test(gapDraft) || !Number.isInteger(seconds) || seconds < 0 || seconds > 300) {
      toast.error('Time between videos must be a whole number from 0 to 300 seconds.');
      return;
    }
    gapSaving.current = true;
    setPending(true);
    try {
      const result = await action(worker.id, 'set-queue-gap', { seconds });
      if (result) { setGapDraft(String(seconds)); setGapDirty(false); }
    } finally { gapSaving.current = false; setPending(false); }
  };
  return <>
    <button ref={trigger} type="button" className="icon-button worker-settings-trigger" title="Worker settings"
      aria-label={`Settings for ${worker.id}`} aria-haspopup="dialog" aria-expanded={open}
      aria-controls={open ? panelId : undefined} onClick={() => setOpen(value => !value)}><Icon name="settings" /></button>
    {open && createPortal(<div ref={panel} id={panelId} className="worker-settings-popover" role="dialog"
      aria-label={`Settings for ${worker.id}`} tabIndex={-1} style={position}>
      <div className="eyebrow">WORKER SETTINGS</div>
      <div className="worker-video-quality" aria-busy={pending || undefined}>
        <label htmlFor={`${panelId}-resolution`}>Resolution</label>
        <select id={`${panelId}-resolution`} value={quality.height} disabled={disabled}
          aria-describedby={`${panelId}-quality-description`}
          onChange={event => changeQuality('height', event.target.value)}>
          {!videoResolutions.some(([height]) => height === quality.height)
            && <option value={quality.height}>{quality.height}p (current)</option>}
          {videoResolutions.map(([height, label]) => <option key={height} value={height}>{label}</option>)}
        </select>
        <label htmlFor={`${panelId}-bitrate`}>Video bitrate</label>
        <select id={`${panelId}-bitrate`} value={quality.bitrateKbps} disabled={disabled}
          aria-describedby={`${panelId}-quality-description ${panelId}-bitrate-description`}
          onChange={event => changeQuality('bitrateKbps', event.target.value)}>
          {!videoBitrates.includes(quality.bitrateKbps)
            && <option value={quality.bitrateKbps}>{bitrateLabel(quality.bitrateKbps)} (current)</option>}
          {videoBitrates.map(bitrate => <option key={bitrate} value={bitrate}>{bitrateLabel(bitrate)}</option>)}
        </select>
        <p id={`${panelId}-bitrate-description`}>Higher settings use more GPU and bandwidth. Higher resolutions may need more bitrate.</p>
        <p id={`${panelId}-quality-description`}>Changes apply immediately to this bot and briefly buffer playback. The queue is kept. Resets on worker restart.</p>
        <span className="worker-quality-status" role="status">{qualitySaving.current ? 'Applying video quality…' : ''}</span>
      </div>
      <form className="worker-queue-limit" onSubmit={saveQueueLimit}>
        <label htmlFor={`${panelId}-queue-limit`}>Queue limit</label>
        <div className="worker-queue-limit-controls">
          <input id={`${panelId}-queue-limit`} type="number" inputMode="numeric" min="1" max="1000" step="1" required
            aria-describedby={`${panelId}-queue-description`} value={limitDraft} disabled={disabled}
            onChange={event => { setLimitDraft(event.target.value); setLimitDirty(true); }} />
          <button type="submit" className="secondary-button" disabled={disabled || Number(limitDraft) === queueLimit}
            aria-busy={pending || undefined}>Save</button>
        </div>
        <p id={`${panelId}-queue-description`}>Applies to queued videos and music (1–1000). Existing items are kept when lowered. Resets on worker restart.</p>
      </form>
      <form className="worker-queue-limit" onSubmit={saveQueueGap}>
        <label htmlFor={`${panelId}-queue-gap`}>Time between videos</label>
        <div className="worker-queue-limit-controls">
          <input id={`${panelId}-queue-gap`} type="number" inputMode="numeric" min="0" max="300" step="1" required
            aria-describedby={`${panelId}-gap-unit ${panelId}-gap-description`} value={gapDraft} disabled={disabled}
            onChange={event => { setGapDraft(event.target.value); setGapDirty(true); }} />
          <span id={`${panelId}-gap-unit`} className="worker-setting-unit">sec</span>
          <button type="submit" className="secondary-button" disabled={disabled || Number(gapDraft) === queueGapSeconds}
            aria-busy={pending || undefined}>Save</button>
        </div>
        <p id={`${panelId}-gap-description`}>Video mode only (0–300 seconds). 0 skips the countdown. Resets on worker restart.</p>
      </form>
      <div className="worker-setting-row">
        <label id={`${panelId}-label`} htmlFor={`${panelId}-switch`}>Derive nickname from content</label>
        <button ref={switchRef} id={`${panelId}-switch`} type="button" role="switch"
          className="worker-setting-switch" aria-labelledby={`${panelId}-label`} aria-checked={enabled}
          aria-describedby={`${panelId}-description`} aria-busy={pending || busy || undefined}
          disabled={disabled} onClick={() => toggle('set-content-nickname', !enabled)}><span /></button>
      </div>
      <p id={`${panelId}-description`}>Uses the current title as this bot’s server nickname. Turning off keeps the last nickname.</p>
      <div className="worker-setting-row">
        <label id={`${panelId}-voice-status-label`} htmlFor={`${panelId}-voice-status-switch`}>Content-aware voice channel status</label>
        <button id={`${panelId}-voice-status-switch`} type="button" role="switch"
          className="worker-setting-switch" aria-labelledby={`${panelId}-voice-status-label`} aria-checked={voiceStatusEnabled}
          aria-describedby={`${panelId}-voice-status-description`} aria-busy={pending || busy || undefined}
          disabled={disabled} onClick={() => toggle('set-voice-channel-status', !voiceStatusEnabled)}><span /></button>
      </div>
      <p id={`${panelId}-voice-status-description`}>Shows playing titles under the Discord channel name and coordinates with other enabled workers.</p>
      <div className="worker-setting-row">
        <label id={`${panelId}-preview-label`} htmlFor={`${panelId}-preview-switch`}>Content Aware Image Preview</label>
        <button id={`${panelId}-preview-switch`} type="button" role="switch"
          className="worker-setting-switch" aria-labelledby={`${panelId}-preview-label`} aria-checked={previewEnabled}
          aria-describedby={`${panelId}-preview-description`} aria-busy={pending || busy || undefined}
          disabled={disabled} onClick={() => togglePreview('aware')}><span /></button>
      </div>
      <p id={`${panelId}-preview-description`}>Use source artwork or a fallback snapshot. Enabling this turns off minute-by-minute snapshots.</p>
      <div className="worker-setting-row">
        <label id={`${panelId}-snapshot-label`} htmlFor={`${panelId}-snapshot-switch`}>Content Snapshot Preview (Every 1 Minute)</label>
        <button id={`${panelId}-snapshot-switch`} type="button" role="switch"
          className="worker-setting-switch" aria-labelledby={`${panelId}-snapshot-label`} aria-checked={snapshotEnabled}
          aria-describedby={`${panelId}-snapshot-description`} aria-busy={pending || busy || undefined}
          disabled={disabled} onClick={() => togglePreview('snapshot')}><span /></button>
      </div>
      <p id={`${panelId}-snapshot-description`}>Show a fresh stream snapshot every minute. Enabling this turns off content-aware artwork. Both previews off shows this worker’s QR preview.</p>
      {!worker.online && <div className="worker-settings-status">Worker offline</div>}
    </div>, document.body)}
  </>;
}

const sourceLabel = kind => ({ youtube: 'YouTube', twitch: 'Twitch', jellyfin: 'Jellyfin', sharetv: 'ShareTV', direct: 'Video', url: 'Video' }[kind] || 'Stream');

function PublicArtwork({ item, queue = false }) {
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [loadedThumbnail, setLoadedThumbnail] = useState(null);
  useEffect(() => { setFailed(false); setAttempt(0); setLoadedThumbnail(null); }, [item?.thumbnail]);
  useEffect(() => {
    if (!failed || attempt >= 2 || !item?.thumbnail) return;
    const timer = setTimeout(() => { setAttempt(value => value + 1); setFailed(false); }, attempt === 0 ? 2000 : 8000);
    return () => clearTimeout(timer);
  }, [failed, attempt, item?.thumbnail]);
  return <div className={`public-artwork ${queue ? 'public-queue-art' : ''}`}>
    {item?.thumbnail && !failed && <img key={item.thumbnail} src={item.thumbnail} alt="" width={queue ? 96 : 280} height={queue ? 54 : 158}
      style={{ position: 'absolute', inset: 0, visibility: loadedThumbnail === item.thumbnail ? 'visible' : 'hidden' }}
      loading={queue ? 'lazy' : 'eager'} decoding="async" referrerPolicy="no-referrer"
      onLoad={() => setLoadedThumbnail(item.thumbnail)} onError={() => { setLoadedThumbnail(null); setFailed(true); }} />}
    {(!item?.thumbnail || failed || loadedThumbnail !== item.thumbnail) && <div className="public-art-fallback"><Icon name="play" size={queue ? 20 : 32} />{!queue && <span>{item ? sourceLabel(item.sourceKind) : 'Ready when you are'}</span>}</div>}
  </div>;
}

function WorkerCard({ worker, guildId, guilds, channels, action, searchYoutube, browseJellyfin, artworkAuth, onModal, busy, refreshChannels, expanded = false, publicView = false }) {
  const status = worker.status;
  const musicMode = worker.musicMode === true || status?.musicMode === true;
  const queue = status?.queue || [];
  const realQueue = queue.filter(item => !item.isFiller);
  const current = status?.current;
  const currentChapter = musicMode ? status?.currentChapter : null;
  const chapters = musicMode && Array.isArray(status?.musicChapters) ? status.musicChapters : [];
  const upcomingChapters = chapters.slice((currentChapter?.index ?? -1) + 1);
  const transition = publicView && !musicMode && current?.isFiller && status?.transition?.kind === 'up-next' && realQueue[0]
    ? status.transition : null;
  const publicItem = transition ? realQueue[0] : current?.isFiller ? null : current;
  const publicDescription = publicItem?.programmeDescription || publicItem?.presenceDetails;
  const [countdown, setCountdown] = useState(0);
  useEffect(() => {
    if (!transition) { setCountdown(0); return; }
    const receivedAt = Date.now();
    const update = () => setCountdown(Math.max(0, Math.ceil(transition.remainingSec - (status?.paused ? 0 : (Date.now() - receivedAt) / 1000))));
    update();
    if (status?.paused) return;
    const timer = setInterval(() => {
      update();
      if (Date.now() - receivedAt >= transition.remainingSec * 1000) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [transition, status?.paused, current?.id, musicMode]);
  const duration = current?.durationSec;
  const position = Number(status?.positionSec) || 0;
  const [source, setSource] = useState('');
  const [destinationKey, setDestinationKey] = useState('');
  const [seek, setSeek] = useState(null);
  const [previewIds, setPreviewIds] = useState(null);
  const [seeking, setSeeking] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [jellyfinOpen, setJellyfinOpen] = useState(false);
  const [clearOpen, setClearOpen] = useState(false);
  const [modeTarget, setModeTarget] = useState(null);
  const [descriptionOpen, setDescriptionOpen] = useState(false);
  useEffect(() => setDescriptionOpen(false), [current?.id, current?.title, publicItem?.id]);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));
  const displayQueue = useMemo(() => {
    if (!previewIds) return realQueue;
    const byId = new Map(realQueue.map(item => [item.id, item]));
    return [...previewIds.map(id => byId.get(id)).filter(Boolean),
      ...realQueue.filter(item => !previewIds.includes(item.id))];
  }, [realQueue, previewIds]);
  const actualQueueIds = realQueue.map(item => item.id).join(',');
  useEffect(() => {
    if (!previewIds) return;
    if (previewIds.join(',') === actualQueueIds) { setPreviewIds(null); return; }
    const timer = setTimeout(() => setPreviewIds(null), 10000);
    return () => clearTimeout(timer);
  }, [actualQueueIds, previewIds]);
  useEffect(() => { if (destinationKey && !channels.some(channel => channelKey(channel) === destinationKey)) setDestinationKey(''); }, [channels, destinationKey]);
  const selected = channels.find(channel => channelKey(channel) === destinationKey);
  const canControl = worker.online && !busy;
  const canAdd = canControl && (publicView ? !!status?.inVoiceChannel : !!(status?.guildId && status?.channelId) || !!selected);
  const channelName = channels.find(channel => channel.guildId === status?.guildId && channel.id === status?.channelId)?.name;
  const destination = () => ({ guildId: selected?.guildId, channelId: selected?.id });
  const send = (operation, payload = {}) => action(worker.id, operation, payload);
  const selectDestination = key => {
    if (!canControl) return;
    const [guildId, channelId] = key.split(':');
    setDestinationKey(key);
    if (status && status.guildId === guildId && status.channelId === channelId) return;
    return send(status ? 'move' : 'join', { guildId, channelId });
  };
  const playSource = value => {
    const where = publicView ? {} : status?.guildId && status?.channelId
      ? { guildId: status.guildId, channelId: status.channelId }
      : destination();
    return send('play', { ...where, source: value });
  };
  const queueJellyfin = itemId => {
    const where = publicView ? {} : status?.guildId && status?.channelId
      ? { guildId: status.guildId, channelId: status.channelId } : destination();
    return send('queue-jellyfin', { ...where, itemId });
  };
  const play = async event => {
    event.preventDefault();
    if (!source.trim()) return;
    if (await playSource(source.trim())) setSource('');
  };
  const reorder = async ({ active, over }) => {
    if (!over || active.id === over.id) return;
    const ids = displayQueue.map(item => item.id);
    const from = ids.indexOf(active.id), to = ids.indexOf(over.id);
    if (from < 0 || to < 0) return;
    const next = arrayMove(ids, from, to);
    setPreviewIds(next);
    if (!await send('reorder', { ids: next })) setPreviewIds(null);
  };
  const moveToTop = async id => {
    const ids = displayQueue.map(item => item.id);
    if (ids[0] === id || !ids.includes(id)) return;
    const next = [id, ...ids.filter(itemId => itemId !== id)];
    setPreviewIds(next);
    if (!await send('reorder', { ids: next })) setPreviewIds(null);
  };
  const commitSeek = async value => {
    if (seeking || !canControl) return;
    const target = Number(value);
    if (!Number.isFinite(target)) return;
    if (Math.round(target) === Math.round(position)) { setSeek(null); return; }
    setSeek(target);
    setSeeking(true);
    try { await send('seek', { positionSec: target }); }
    finally { setSeeking(false); setSeek(null); }
  };
  return <article className={`worker-card ${expanded ? 'expanded' : ''} ${worker.online ? '' : 'offline'} ${publicView ? 'public-player' : ''}`}>
    <header className="worker-header">
      <div className="avatar-wrap">
        {worker.profile?.avatarUrl ? <img className="avatar" src={worker.profile.avatarUrl} alt="" /> : <div className="avatar avatar-fallback">{worker.id.slice(0, 1).toUpperCase()}</div>}
        <span className={`presence ${worker.online ? 'on' : ''}`} />
      </div>
      <div className="worker-title">
        <div className="eyebrow">{publicView ? 'YOUR SHARED PLAYER' : `STREAM WORKER · ${worker.id}`}</div>
        <h2>{worker.profile?.displayName || worker.id}</h2>
        <div className="worker-subtitle">{worker.online ? publicView ? status?.inVoiceChannel ? 'In a voice channel' : 'Standing by' : status?.channelId ? <><Icon name="audio" size={13} /> {channelName || `Voice ${status.channelId}`}</> : 'Standing by' : 'Offline'}</div>
      </div>
      {publicView && <div className="public-mode-switch" role="group" aria-label="Playback mode">
        {[false, true].map(enabled => <button type="button" key={String(enabled)} aria-pressed={musicMode === enabled}
          disabled={!canControl || modeTarget !== null} onClick={() => { if (musicMode !== enabled) setModeTarget(enabled); }}>
          <Icon name={enabled ? 'audio' : 'play'} size={15} />{enabled ? 'Music' : 'Video'}</button>)}
      </div>}
      {!publicView && <div className="worker-header-actions">
        <button type="button" className="icon-button schedule-trigger" title="Scheduled content" aria-label={`Scheduled content for ${worker.id}`} onClick={() => onModal({ kind: 'schedule', worker })}><Icon name="clock" /></button>
        <WorkerSettings key={worker.id} worker={worker} action={action} busy={busy} />
        <button type="button" className={`mode-toggle ${musicMode ? 'active' : ''}`}
          aria-label={`Turn Music Mode ${musicMode ? 'off' : 'on'} for ${worker.id}`}
          aria-pressed={musicMode} disabled={!canControl}
          onClick={() => send('toggle-music-mode')}>
          ♫ <span>{musicMode ? 'Music on' : 'Music mode'}</span>
        </button>
        <button className="icon-button" title="Change display name" aria-label="Change display name" onClick={() => onModal({ kind: 'name', worker })} disabled={!worker.online}><Icon name="edit" /></button>
        <div className="stats-wrap">
          <button className="icon-button" title="Stream stats" aria-label="Stream stats" onClick={event => event.currentTarget.parentElement.classList.toggle('open')}><Icon name="info" /></button>
          <div className="stats-popover">
            <div className="eyebrow">SIGNAL DETAILS</div>
            <dl>
              <dt>Target bitrate</dt><dd>{status?.stats?.targetBitrateKbps ? `${status.stats.targetBitrateKbps} kbps` : '—'}</dd>
              <dt>Measured send</dt><dd>{Number.isFinite(status?.stats?.rtcBitrateKbps) ? `${status.stats.rtcBitrateKbps} kbps` : '—'}</dd>
              <dt>Video</dt><dd>{status?.stats ? `${status.stats.videoCodec} · ${status.stats.videoEncoder}` : '—'}</dd>
              <dt>Output</dt><dd>{status?.stats ? `${status.stats.width} × ${status.stats.height} · ${status.stats.fps} fps` : '—'}</dd>
              <dt>RTC sent</dt><dd>{status?.stats ? `${(status.stats.rtcBytesSent / 1048576).toFixed(1)} MiB` : '—'}</dd>
              <dt>Worker ID</dt><dd>{worker.id}</dd>
              <dt>User ID</dt><dd>{worker.userId || '—'}</dd>
            </dl>
          </div>
        </div>
      </div>}
    </header>

    <div className="now-playing">
      <div className="section-topline"><span className="live-dot" /> {publicView && current?.isFiller ? transition ? 'UP NEXT' : 'READY TO PLAY' : 'NOW PLAYING'} <span className="stage-state">{publicView && current?.isFiller ? transition ? countdown > 0 ? `Up next in ${countdown}s` : 'Starting next…' : 'READY' : status?.paused ? 'PAUSED' : status?.isFiller ? 'FILLER' : status?.isLive ? 'LIVE' : current ? 'PLAYING' : 'IDLE'}</span></div>
      {publicView ? <div className="public-current-media"><PublicArtwork item={publicItem} /><div className="public-current-copy">
        <div className="public-media-tags">{publicItem && <span>{sourceLabel(publicItem.sourceKind)}</span>}{musicMode && <span>♫ Music</span>}{status?.isLive && <span className="public-live">Live</span>}</div>
        <h1>{currentChapter?.title || publicItem?.presenceTitle || publicItem?.contentTitle || publicItem?.title || (current?.isFiller ? musicMode ? 'Ready for music' : 'Ready for the next video' : 'Nothing on air yet')}</h1>
        {publicItem?.programmeDescription && publicItem?.presenceDetails && <div className="public-episode">{publicItem.presenceDetails}</div>}
        {publicDescription ? <div className={`public-synopsis ${descriptionOpen ? 'is-open' : ''}`}><p>{publicDescription}</p>{publicDescription.length > 80 && <button type="button" aria-expanded={descriptionOpen} onClick={() => setDescriptionOpen(!descriptionOpen)}>{descriptionOpen ? 'Show less' : 'Read more'}</button>}</div> : <p className="public-caption">{transition ? 'Your next video will start shortly.' : current?.isFiller ? 'Add something to the queue to keep watching together.' : current ? musicMode ? 'Audio playing through the voice channel' : status?.isLive ? 'Live stream' : 'Video on demand' : 'Add a video or find something on YouTube to start watching together.'}</p>}
      </div></div> : <>{current?.thumbnail && <img className="playing-thumb" src={current.thumbnail} alt="" referrerPolicy="no-referrer"
        onError={event => { event.currentTarget.style.display = 'none'; }} />}
      <div className="playing-title">{currentChapter?.title || current?.title || 'Nothing on air'}</div>
      <div className="playing-meta">{currentChapter ? `From ${current.title}` : current ? current.isFiller ? musicMode ? 'Ready for music' : 'Ready for the next video' : musicMode ? 'Audio plays through the bot’s voice' : current.isLive ? 'Live source' : 'Video on demand' : 'Join a voice channel to get started'}</div></>}
      <div className="progress-row"><span>{publicView && current?.isFiller ? transition ? `${countdown}s remaining` : 'Ready when you are' : fmt(seek ?? position)}</span><span>{publicView && current?.isFiller ? '' : duration ? fmt(duration) : status?.isLive ? 'LIVE' : '—:—'}</span></div>
      {duration && !current?.isFiller ? <input className="seek-slider" aria-label="Seek playback position" type="range"
        min="0" max={duration} value={seek ?? position} onChange={event => setSeek(Number(event.target.value))}
        onPointerUp={event => void commitSeek(event.currentTarget.value)}
        onKeyUp={event => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key)) void commitSeek(event.currentTarget.value); }}
        disabled={!canControl || seeking}
        style={{ '--seek-percent': `${Math.min(100, (seek ?? position) / duration * 100)}%` }} />
        : <div className="visual-progress"><span style={{ width: transition && duration > 0 ? `${Math.min(100, countdown / duration * 100)}%` : '0%' }} /></div>}
    </div>

    <div className="transport">
      <button className="transport-main" disabled={!canControl || !current} title={status?.paused ? 'Resume' : 'Pause'} onClick={() => send(status?.paused ? 'resume' : 'pause')}><Icon name={status?.paused ? 'play' : 'pause'} size={20} /></button>
      <button className="transport-button" disabled={!canControl || !current || current?.isFiller || status?.isLive} onClick={() => send('scrub', { deltaSec: -30 })}>−30s</button>
      <button className="transport-button" disabled={!canControl || !current || current?.isFiller || status?.isLive} onClick={() => send('scrub', { deltaSec: 30 })}>+30s</button>
      <span className="transport-spacer" />
      <button className="transport-button" disabled={!canControl || !current} title="Skip" onClick={() => send('skip')}><Icon name="skip" /></button>
      {!publicView && <button className="transport-button danger" disabled={!canControl || !status} title="Stop and leave" onClick={() => send('stop')}><Icon name="stop" /></button>}
    </div>

    <div className="card-divider" />
    <div className="queue-title"><span>UP NEXT</span><span className="queue-count">{upcomingChapters.length + realQueue.length}</span>
      {realQueue.length > 0 && <button type="button" className="clear-queue-trigger" disabled={!canControl} onClick={() => setClearOpen(true)}>Clear queue</button>}</div>
    <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={event => void reorder(event)}>
      <SortableContext items={displayQueue.map(item => item.id)} strategy={verticalListSortingStrategy}>
        <div className="queue-list">
          {upcomingChapters.map((chapter, index) => <div className="queue-item chapter-item" key={`chapter-${chapter.startSec}`}>
            <span className="queue-index">{String(index + 1).padStart(2, '0')}</span>
            {current?.thumbnail && <img className="queue-thumb" src={current.thumbnail} alt="" loading="lazy" referrerPolicy="no-referrer" />}
            <div className="queue-copy"><strong>{chapter.title}</strong><small>Mix chapter · {chapter.endSec != null ? fmt(chapter.endSec - chapter.startSec) : fmt(chapter.startSec)}</small></div>
          </div>)}
          {displayQueue.length ? displayQueue.map((item, index) =>
            <SortableQueueItem key={item.id} item={item} index={index + upcomingChapters.length} canControl={canControl}
              publicView={publicView} isFirst={index === 0} onTop={queueId => void moveToTop(queueId)}
              onRemove={queueId => void send('remove-queued', { queueId })} />)
            : !upcomingChapters.length && <div className="queue-empty">{musicMode ? 'No music in the queue yet.' : 'No videos in the queue yet.'}</div>}
        </div>
      </SortableContext>
    </DndContext>

    <form className="add-form" onSubmit={play}>
      <label htmlFor={`source-${worker.id}`}>ADD TO QUEUE</label>
      <div className="input-row"><input id={`source-${worker.id}`} value={source} onChange={event => setSource(event.target.value)} placeholder={musicMode ? 'Paste a music URL' : 'Paste a video URL or ShareTV slug'} disabled={!canAdd} /><button className="add-button" disabled={!canAdd || !source.trim()} title="Play or queue"><Icon name="plus" /></button></div>
      {expanded && <button type="button" className="youtube-search-trigger" disabled={!canAdd} onClick={() => setSearchOpen(true)}><Icon name="search" size={17} /> Search YouTube</button>}
      {expanded && worker.jellyfinEnabled && <button type="button" className="youtube-search-trigger jellyfin-search-trigger" disabled={!canAdd} onClick={() => setJellyfinOpen(true)}><Icon name="search" size={17} /> Browse Jellyfin</button>}
      {publicView && !status?.inVoiceChannel && <p className="public-hint">Ask the stream owner to join a voice channel before adding media.</p>}
    </form>
    {!publicView && <div className="channel-controls">
      <ChannelPicker workerId={worker.id} channels={channels} selected={selected ? channelKey(selected) : ''}
        onSelect={selectDestination} disabled={!canControl} onRefresh={refreshChannels} />
      <button className="text-button manual" onClick={() => onModal({ kind: 'channel', worker, guildId, guilds })} disabled={!canControl}>Use IDs</button>
    </div>}
    {searchOpen && createPortal(<YoutubeSearchModal workerName={worker.profile?.displayName || worker.id}
      close={() => setSearchOpen(false)} search={(query, page, type) => searchYoutube(worker.id, query, page, type)} add={playSource} />, document.body)}
    {jellyfinOpen && createPortal(<JellyfinBrowser workerName={worker.profile?.displayName || worker.id}
      artworkAuth={artworkAuth} close={() => setJellyfinOpen(false)} browse={params => browseJellyfin(worker.id, params)} add={queueJellyfin} />, document.body)}
    {modeTarget !== null && createPortal(<ModeSwitchModal target={modeTarget} current={musicMode} busy={busy} available={worker.online}
      close={() => setModeTarget(null)} confirm={() => send('toggle-music-mode', { enabled: modeTarget })} />, document.body)}
    {clearOpen && createPortal(<ClearQueueModal count={realQueue.length} close={() => setClearOpen(false)}
      confirm={async () => { const result = await send('clear-queue'); if (result) setPreviewIds(null); return result; }} />, document.body)}
  </article>;
}

function ModeSwitchModal({ target, current, busy, available, close, confirm }) {
  const [working, setWorking] = useState(false);
  const pending = useRef(false);
  const dialog = useRef(null);
  const closeRef = useRef(close);
  closeRef.current = close;
  const titleId = useId();
  const descriptionId = useId();
  useEffect(() => {
    const previous = document.activeElement;
    dialog.current?.querySelector('button')?.focus();
    return () => { if (previous?.isConnected) previous.focus(); };
  }, []);
  useEffect(() => {
    const onKey = event => {
      if (event.key === 'Escape') { event.preventDefault(); if (!pending.current) closeRef.current(); }
      if (event.key === 'Tab') {
        const buttons = [...dialog.current.querySelectorAll('button:not(:disabled)')];
        if (!buttons.length) { event.preventDefault(); dialog.current.focus(); return; }
        const first = buttons[0], last = buttons[buttons.length - 1];
        if (event.shiftKey && (document.activeElement === first || !buttons.includes(document.activeElement))) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && (document.activeElement === last || !buttons.includes(document.activeElement))) { event.preventDefault(); first.focus(); }
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);
  const submit = async () => {
    if (pending.current || busy || !available) return;
    if (current === target) { close(); return; }
    pending.current = true;
    setWorking(true);
    try { if (await confirm()) close(); }
    finally { pending.current = false; setWorking(false); }
  };
  const label = target ? 'Music' : 'Video';
  return <div className="modal-backdrop mode-switch-backdrop" onMouseDown={() => { if (!pending.current) close(); }}>
    <section ref={dialog} tabIndex={-1} className="modal mode-switch-modal" role="alertdialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={descriptionId} aria-busy={working} onMouseDown={event => event.stopPropagation()}>
      <div className="eyebrow">PLAYBACK MODE</div><h2 id={titleId}>Switch to {label}?</h2>
      <div id={descriptionId}><p>{target ? 'Audio will play through the bot’s voice in the voice channel. The Go Live stream will show a music visualization, now playing and the queue instead of video.' : 'Audio and video will play through the Go Live stream again. Music through the bot’s voice will stop.'}</p>
        <p className="mode-switch-note">Playing media may briefly restart at its current position; live streams reconnect at the live edge. Your queued media stays.</p></div>
      {current === target && <p role="status">The player is already in {label} mode.</p>}
      <div className="modal-actions"><button type="button" className="secondary-button" disabled={working} onClick={close}>Cancel</button>
        <button type="button" className="primary-button" disabled={working || busy || !available} onClick={() => void submit()}>{working ? 'Switching…' : current === target ? 'Done' : `Switch to ${label}`}</button></div>
    </section>
  </div>;
}

function ClearQueueModal({ count, close, confirm }) {
  const [working, setWorking] = useState(false);
  useEffect(() => {
    const onKey = event => { if (event.key === 'Escape' && !working) close(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [close, working]);
  const submit = async () => {
    if (working) return;
    setWorking(true);
    try { if (await confirm()) close(); }
    finally { setWorking(false); }
  };
  return <div className="modal-backdrop clear-queue-backdrop" onMouseDown={() => { if (!working) close(); }}>
    <section className="modal clear-queue-modal" role="alertdialog" aria-modal="true" aria-labelledby="clear-queue-title" onMouseDown={event => event.stopPropagation()}>
      <div className="eyebrow">QUEUE MANAGEMENT</div>
      <h2 id="clear-queue-title">Clear the queue?</h2>
      <p>This removes {count} upcoming {count === 1 ? 'item' : 'items'}. The current playback keeps going.</p>
      <div className="modal-actions"><button type="button" className="secondary-button" onClick={close} disabled={working}>Keep queue</button>
        <button type="button" className="clear-queue-confirm" autoFocus disabled={working} onClick={() => void submit()}>{working ? 'Clearing…' : 'Clear queue'}</button></div>
    </section>
  </div>;
}

function SearchThumbnail({ result }) {
  const [failed, setFailed] = useState(0);
  const fallback = `https://i.ytimg.com/vi/${result.id}/hqdefault.jpg`;
  if (failed > 1 || (result.type === 'playlist' && (failed || !result.thumbnail))) return <div className="search-thumb-placeholder" aria-hidden="true">▶</div>;
  return <img src={failed ? fallback : result.thumbnail} alt="" loading="eager" referrerPolicy="no-referrer"
    onError={() => setFailed(previous => result.thumbnail === fallback ? 2 : previous + 1)} />;
}

function YoutubeSearchModal({ workerName, close, search, add }) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState(null);
  const [loading, setLoading] = useState(false);
  const [page, setPage] = useState(1);
  const [type, setType] = useState('all');
  const [activeQuery, setActiveQuery] = useState('');
  const [hasMore, setHasMore] = useState(false);
  const [adding, setAdding] = useState(null);
  const [added, setAdded] = useState([]);
  const [error, setError] = useState('');
  useEffect(() => {
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = event => { if (event.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey);
    return () => { document.body.style.overflow = previous; document.removeEventListener('keydown', onKey); };
  }, [close]);
  const submit = async (event, filter = type) => {
    event.preventDefault();
    if (loading) return;
    setType(filter); setHasMore(false);
    if (query.trim().length < 2) { setResults(null); return; }
    setLoading(true); setError(''); setResults(null); setAdded([]);
    try {
      const { results: found = [], hasMore } = await search(query.trim(), 1, filter);
      setResults(found); setPage(1); setActiveQuery(query.trim()); setHasMore(hasMore ?? found.length === 10);
    }
    catch (failure) { setError(failure.message || 'Search failed.'); }
    finally { setLoading(false); }
  };
  const loadMore = async () => {
    if (loading || !hasMore || !activeQuery) return;
    setLoading(true); setError('');
    try {
      const nextPage = page + 1;
      const { results: found = [], hasMore: more } = await search(activeQuery, nextPage, type);
      setResults(previous => {
        const seen = new Set(previous.map(result => result.id));
        return [...previous, ...found.filter(result => !seen.has(result.id))];
      });
      setPage(nextPage); setHasMore((more ?? found.length === 10) && nextPage < 20);
    } catch (failure) { setError(failure.message || 'Could not load more results.'); }
    finally { setLoading(false); }
  };
  const addResult = async result => {
    if (adding) return;
    setAdding(result.id);
    try { if (await add(result.url)) setAdded(previous => [...previous, result.id]); }
    finally { setAdding(null); }
  };
  return <div className="modal-backdrop search-backdrop" onMouseDown={close}>
    <section className="modal youtube-search-modal" role="dialog" aria-modal="true" aria-labelledby="youtube-search-title" onMouseDown={event => event.stopPropagation()}>
      <div className="search-modal-header"><div><div className="eyebrow">ADD TO {workerName.toUpperCase()}</div><h2 id="youtube-search-title">Search YouTube</h2></div>
        <button type="button" className="search-close" aria-label="Close search" onClick={close}>×</button></div>
      <form className="youtube-search-form" onSubmit={submit}>
        <input aria-label="Search YouTube" autoFocus value={query} maxLength="120" onChange={event => setQuery(event.target.value)} placeholder="Search videos, artists, or playlists" />
        <button className="primary-button" disabled={loading || query.trim().length < 2} type="submit">{loading ? 'Searching…' : 'Search'}</button>
      </form>
      <div className="search-filters" role="group" aria-label="Result type">
        {Object.entries({ all: 'All', 'static-content': 'Videos', playlist: 'Playlists' }).map(([key, label]) =>
          <button key={key} type="button" disabled={loading} aria-pressed={type === key}
            onClick={event => void submit(event, key)}>{label}</button>)}
      </div>
      <div className="search-results" aria-live="polite">
        {error && <p className="search-state error-note">{error}</p>}
        {loading && !results && <p className="search-state">Searching YouTube…</p>}
        {results && !results.length && <p className="search-state">No results found. Try another search.</p>}
        {results?.map(result => <div className="search-result" key={result.id}>
          <SearchThumbnail result={result} />
          <div className="search-result-copy"><strong>{result.title}</strong><small>{result.type === 'playlist' ? 'Playlist' : 'Video'}{result.durationSec ? ` · ${fmt(result.durationSec)}` : ''}</small>
            {result.description && <p>{result.description}</p>}</div>
          <button type="button" className="secondary-button search-add" disabled={!!adding || added.includes(result.id)} onClick={() => void addResult(result)}>
            {added.includes(result.id) ? 'Added' : adding === result.id ? 'Adding…' : result.type === 'playlist' ? 'Queue playlist' : 'Add to queue'}</button>
        </div>)}
        {results && hasMore && <button type="button" className="secondary-button search-more" disabled={loading} onClick={() => void loadMore()}>
          {loading ? 'Loading…' : 'Load more results'}</button>}
      </div>
    </section>
  </div>;
}

function JellyfinArtwork({ path, answer, title }) {
  const [src, setSrc] = useState('');
  const frame = useRef(null);
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    let url;
    setSrc('');
    const fetchArtwork = () => fetch(apiRoute(path), { signal: controller.signal, headers: { Accept: 'image/*', ...(answer ? { Authorization: `Bearer ${answer}` } : {}) } })
      .then(response => { if (!response.ok) throw new Error('Artwork unavailable'); return response.blob(); })
      .then(blob => { if (!blob.type.startsWith('image/')) return; if (!controller.signal.aborted) { url = URL.createObjectURL(blob); setSrc(url); } }).catch(() => {});
    const observer = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) { observer.disconnect(); void fetchArtwork(); } }, { rootMargin: '100px' });
    if (frame.current) observer.observe(frame.current);
    return () => { observer.disconnect(); controller.abort(); if (url) URL.revokeObjectURL(url); };
  }, [path, answer]);
  return <span ref={frame} className="jellyfin-art-frame">{src ? <img src={src} alt="" /> : <span className="jellyfin-art-placeholder" aria-hidden="true">{title?.slice(0, 1)}</span>}</span>;
}

function JellyfinBrowser({ workerName, close, browse, add, artworkAuth }) {
  const [query, setQuery] = useState('');
  const [items, setItems] = useState(null);
  const [searchedQuery, setSearchedQuery] = useState('');
  const [path, setPath] = useState([]);
  const [loading, setLoading] = useState(false);
  const [adding, setAdding] = useState(null);
  const [added, setAdded] = useState([]);
  const [error, setError] = useState('');
  const dialog = useRef(null);
  const request = useRef(0);
  useEffect(() => {
    const previousFocus = document.activeElement;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = event => {
      if (event.key === 'Escape') { event.preventDefault(); close(); }
      if (event.key !== 'Tab') return;
      const controls = [...dialog.current.querySelectorAll('button:not(:disabled), input:not(:disabled)')];
      const first = controls[0], last = controls[controls.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    document.addEventListener('keydown', onKey);
    return () => { request.current++; document.body.style.overflow = previousOverflow; document.removeEventListener('keydown', onKey); previousFocus?.focus(); };
  }, []);
  const load = async (params, nextPath) => {
    const id = ++request.current;
    setLoading(true); setError(''); setItems(null); setPath(nextPath);
    try {
      const response = await browse(params);
      if (request.current === id) setItems(response.items || []);
    } catch (failure) { if (request.current === id) setError(failure.message || 'Could not load the Jellyfin library.'); }
    finally { if (request.current === id) setLoading(false); }
  };
  const search = event => { event.preventDefault(); if (query.trim()) { setSearchedQuery(query.trim()); void load({ q: query.trim() }, []); } };
  const open = item => {
    const key = item.type.toLowerCase() === 'series' ? 'seriesId' : 'seasonId';
    void load({ [key]: item.id }, [...path, { title: item.title, params: { [key]: item.id } }]);
  };
  const queue = async item => {
    if (adding) return;
    setAdding(item.id); setError('');
    try {
      if (await add(item.id)) setAdded(previous => [...previous, item.id]);
      else setError('Could not add this item. Please try again.');
    } catch (failure) { setError(failure.message || 'Could not add this item.'); }
    finally { setAdding(null); }
  };
  return <div className="modal-backdrop search-backdrop" onMouseDown={close}>
    <section ref={dialog} className="modal youtube-search-modal jellyfin-modal" role="dialog" aria-modal="true" aria-labelledby="jellyfin-title" onMouseDown={event => event.stopPropagation()}>
      <div className="search-modal-header"><div><div className="eyebrow">ADD TO {workerName.toUpperCase()}</div><h2 id="jellyfin-title">Jellyfin library</h2></div><button type="button" className="search-close" aria-label="Close Jellyfin library" onClick={close}>×</button></div>
      <form className="youtube-search-form" onSubmit={search}><input autoFocus aria-label="Search Jellyfin" value={query} maxLength="120" onChange={event => setQuery(event.target.value)} placeholder="Search movies, series, or playlists" /><button className="primary-button" type="submit" disabled={loading || !query.trim()}>Search</button></form>
      {path.length > 0 && <nav className="jellyfin-breadcrumbs" aria-label="Library location"><button type="button" className="text-button" disabled={loading} onClick={() => void load({ q: searchedQuery }, [])}>Search results</button>{path.map((part, index) => <React.Fragment key={index}><span aria-hidden="true">/</span><button type="button" className="text-button" disabled={loading || index === path.length - 1} aria-current={index === path.length - 1 ? 'page' : undefined} onClick={() => void load(part.params, path.slice(0, index + 1))}>{part.title}</button></React.Fragment>)}</nav>}
      <div className={`search-results jellyfin-results ${path.length > 1 ? 'jellyfin-episodes' : 'jellyfin-posters'}`} aria-live="polite" aria-busy={loading}>
        {error && <p className="search-state error-note" role="alert">{error}</p>}
        {loading && <p className="search-state">Loading library…</p>}
        {!loading && items === null && !error && <p className="search-state">Search your library to find movies, series, and playlists.</p>}
        {items?.length === 0 && <p className="search-state">No items found. Try another search.</p>}
        {items?.map(item => {
          const type = item.type.toLowerCase();
          const navigable = type === 'series' || type === 'season';
          return <article className={`jellyfin-card jellyfin-${type}`} key={item.id}>
            <div className="jellyfin-art">
              {navigable ? <button className="jellyfin-open" aria-label={`${item.title}: ${type === 'series' ? 'View seasons' : 'View episodes'}`} onClick={() => open(item)} disabled={loading}><JellyfinArtwork path={item.artwork} answer={artworkAuth} title={item.title} /></button> : <JellyfinArtwork path={item.artwork} answer={artworkAuth} title={item.title} />}
              {type === 'season' && <button className="jellyfin-queue-overlay" disabled={!!adding || added.includes(item.id)} onClick={() => void queue(item)}>{added.includes(item.id) ? 'Added' : adding === item.id ? 'Adding…' : '＋ Queue season'}</button>}
            </div>
            <div className="jellyfin-copy"><strong>{item.title}</strong><small>{[type === 'episode' && `S${item.seasonNumber ?? '?'} · E${item.episodeNumber ?? '?'}`, item.year, item.durationSec && fmt(item.durationSec), item.type].filter(Boolean).join(' · ')}</small>{type === 'episode' && item.overview && <p>{item.overview}</p>}
            {!navigable && <button className="secondary-button" disabled={!!adding || added.includes(item.id)} onClick={() => void queue(item)}>{added.includes(item.id) ? 'Added' : adding === item.id ? 'Adding…' : type === 'playlist' ? 'Queue playlist' : 'Add to queue'}</button>}</div>
          </article>;
        })}
      </div>
    </section>
  </div>;
}

function Modal({ modal, close, action, guildId }) {
  const [name, setName] = useState(modal.worker.profile?.displayName || '');
  const [manualGuild, setManualGuild] = useState(modal.worker.status?.guildId || guildId || '');
  const [manualChannel, setManualChannel] = useState(modal.worker.status?.channelId || '');
  const submit = async event => {
    event.preventDefault();
    const operation = modal.kind === 'name' ? 'set-name' : modal.worker.status ? 'move' : 'join';
    const payload = modal.kind === 'name' ? { name, guildId: manualGuild } : { guildId: manualGuild, channelId: manualChannel };
    if (await action(modal.worker.id, operation, payload)) close();
  };
  return <div className="modal-backdrop" onMouseDown={close}><div className="modal" role="dialog" aria-modal="true" aria-label={modal.kind === 'name' ? 'Change display name' : 'Join or switch channel'} onMouseDown={event => event.stopPropagation()}>
    <div className="eyebrow">{modal.worker.id.toUpperCase()} · {modal.kind === 'name' ? 'IDENTITY' : 'VOICE ROUTING'}</div>
    <h2>{modal.kind === 'name' ? 'Change display name' : 'Use Discord IDs'}</h2>
    <p>{modal.kind === 'name' ? 'We’ll try the account’s global display name first. If Discord refuses it, the CS bot will set a nickname in the selected server.' : 'Use this for a server or channel that is not listed in the dropdown.'}</p>
    <form onSubmit={submit}>
      {modal.kind === 'name' && <label>New name<input value={name} maxLength="32" onChange={event => setName(event.target.value)} autoFocus required /></label>}
      <label>Server ID<input value={manualGuild} onChange={event => setManualGuild(event.target.value)} inputMode="numeric" placeholder="17–20 digit guild ID" required /></label>
      {modal.kind === 'channel' && <label>Voice channel ID<input value={manualChannel} onChange={event => setManualChannel(event.target.value)} inputMode="numeric" placeholder="17–20 digit channel ID" required /></label>}
      <div className="modal-actions"><button type="button" className="secondary-button" onClick={close}>Cancel</button><button type="submit" className="primary-button">{modal.kind === 'name' ? 'Save name' : modal.worker.status ? 'Switch channel' : 'Join channel'}</button></div>
    </form>
  </div></div>;
}

function PublicWorkerPage() {
  const [worker, setWorker] = useState(null);
  const [busy, setBusy] = useState(false);
  const [expired, setExpired] = useState(false);
  const refresh = useCallback(async () => {
    try {
      const state = await api(null, `/api/public/${publicId}/state`);
      setWorker(state.worker);
    } catch (failure) {
      if ([404, 410, 429].includes(failure.status)) setExpired(true);
      else toast.error(failure.message);
    }
  }, []);
  useEffect(() => { void refresh(); const timer = setInterval(() => void refresh(), 5000); return () => clearInterval(timer); }, [refresh]);
  const action = async (_workerId, operation, payload = {}) => {
    setBusy(true);
    try {
      const result = await api(null, `/api/public/${publicId}/actions`,
        { method: 'POST', body: JSON.stringify({ operation, ...payload }) });
      toast.success(result.message || 'Done.');
      await refresh();
      return result;
    } catch (failure) {
      if ([404, 410].includes(failure.status)) setExpired(true);
      toast.error(failure.message);
      return null;
    } finally { setBusy(false); }
  };
  const searchYoutube = async (_workerId, query, page = 1, type = 'all') => api(null, `/api/public/${publicId}/search?q=${encodeURIComponent(query)}&page=${page}&type=${type}`);
  const browseJellyfin = (_workerId, params) => api(null, `/api/public/${publicId}/jellyfin?${new URLSearchParams(params)}`);
  const current = worker?.status?.current;
  const auroraItem = current?.isFiller
    ? worker?.status?.transition?.kind === 'up-next' && !worker?.musicMode && !worker?.status?.musicMode
      ? worker?.status?.queue?.find(item => !item.isFiller) : null
    : current;
  const playing = !!(!expired && worker?.online && worker?.status?.inVoiceChannel
    && current && !current.isFiller && !worker.status.isFiller && !worker.status.paused);
  return <div className="app-shell public-shell"><PublicAurora artwork={expired ? null : auroraItem?.thumbnail} playing={playing} /><Toaster position="top-right" theme="dark" richColors closeButton />
    <main className="main-content detail-mode">
      <div className="topbar"><div className="topbar-identity"><span className="public-brand-mark" aria-hidden="true">▶</span><span className="public-wordmark" title={brandTitle}>{brandTitle}<span> / stream</span></span></div><span className="public-room-label">Shared player</span></div>
      <div className="detail-view">
        {expired ? <div className="empty-fleet">This player is unavailable. The worker must be active in a server voice channel.</div>
          : worker ? <WorkerCard worker={worker} guildId="" guilds={[]} channels={[]} action={action} searchYoutube={searchYoutube} browseJellyfin={browseJellyfin}
              onModal={() => {}} busy={busy} expanded publicView />
            : <div className="empty-fleet">Connecting to the stream worker…</div>}
      </div>
    </main>
  </div>;
}

function AdminApp() {
  const [selectedWorkerId, setSelectedWorkerId] = useState(workerIdFromHash);
  const [answer, setAnswer] = useState(() => sessionStorage.getItem('stream-dashboard-password') || '');
  const [login, setLogin] = useState('');
  const [state, setState] = useState(null);
  const [guildId, setGuildId] = useState('');
  const [modal, setModal] = useState(null);
  const [showApiKeys, setShowApiKeys] = useState(false);
  const [busy, setBusy] = useState({});
  const [error, setError] = useState('');
  useEffect(() => {
    const onRoute = () => { setSelectedWorkerId(workerIdFromHash()); window.scrollTo(0, 0); };
    window.addEventListener('hashchange', onRoute);
    return () => window.removeEventListener('hashchange', onRoute);
  }, []);
  useEffect(() => { if (error) toast.error(error); }, [error]);
  const refresh = useCallback(async () => {
    if (!answer) return;
    try {
      const next = await api(answer, `/api/state${guildId ? `?guildId=${encodeURIComponent(guildId)}` : ''}`);
      setState(next);
      setError('');
      if (!guildId && next.guilds.length) setGuildId(next.guilds[0].id);
    } catch (failure) {
      if (failure.status === 401) { sessionStorage.removeItem('stream-dashboard-password'); setAnswer(''); setState(null); }
      setError(failure.message);
    }
  }, [answer, guildId]);
  useEffect(() => { void refresh(); const timer = setInterval(() => void refresh(), 5000); return () => clearInterval(timer); }, [refresh]);
  const workers = useMemo(() => state?.workers || [], [state]);
  const channelsFor = worker => worker.availableChannels || [];
  const loadWorkerChannels = async workerId => {
    try {
      const result = await api(answer, `/api/workers/${encodeURIComponent(workerId)}/channels?refresh=true`);
      if (result.warning) toast.error(result.warning);
      setState(previous => previous && ({ ...previous, workers: previous.workers.map(worker => worker.id === workerId ? { ...worker, availableChannels: result.availableChannels || [] } : worker) }));
      return result;
    } catch (failure) { toast.error(failure.message); return null; }
  };
  const selectedWorker = workers.find(worker => worker.id === selectedWorkerId);
  const action = async (workerId, operation, payload = {}) => {
    setBusy(previous => ({ ...previous, [workerId]: true }));
    try {
      const result = await api(answer, `/api/workers/${encodeURIComponent(workerId)}/actions`,
        { method: 'POST', body: JSON.stringify({ operation, ...payload }) });
      toast.success(result.message || 'Done.');
      setError('');
      await refresh();
      return result;
    } catch (failure) { toast.error(failure.message); return null; }
    finally { setBusy(previous => ({ ...previous, [workerId]: false })); }
  };
  const browseJellyfin = (workerId, params) => api(answer, `/api/workers/${encodeURIComponent(workerId)}/jellyfin?${new URLSearchParams(params)}`);
  const searchYoutube = async (workerId, query, page = 1, type = 'all') => api(answer, `/api/workers/${encodeURIComponent(workerId)}/search?q=${encodeURIComponent(query)}&page=${page}&type=${type}`);
  const scheduleRequest = async (route, options = {}, quiet = false) => {
    if (!route) { toast.error(options.error); return null; }
    try { const result = await api(answer, route, options); if (options.method === 'POST' && !quiet) toast.success('Schedule created.'); if (options.method === 'PUT' && !quiet) toast.success('Schedule updated.'); if (options.method === 'DELETE') toast.success(result.deleted ? 'Schedule deleted.' : 'Schedule cancelled.'); return result; }
    catch (failure) { if (!quiet) toast.error(failure.message); return null; }
  };
  if (!answer) return <div className="login-page"><Toaster position="top-right" theme="dark" richColors closeButton />
    <div className="login-glow" /><div className="login-card">
    <div className="brand-mark">▶</div><div className="eyebrow">{brandTitle} CONTROL ROOM</div>
    <h1>Stream Deck</h1><p>Your Discord streams, all in one place.</p>
    <form onSubmit={event => { event.preventDefault(); sessionStorage.setItem('stream-dashboard-password', login); setAnswer(login); }}>
      <label htmlFor="dashboard-answer">Dashboard password</label><input id="dashboard-answer" type="password" value={login} onChange={event => setLogin(event.target.value)} autoComplete="current-password" placeholder="Password" required />
      <button className="primary-button" type="submit">Open control room <span>→</span></button>
    </form>
  </div></div>;
  return <div className="app-shell"><Toaster position="top-right" theme="dark" richColors closeButton />
    <aside className="sidebar"><div className="sidebar-brand"><div className="brand-mark">▶</div><span className="sidebar-wordmark" title={brandTitle}>{brandTitle}<span className="brand-light">/STREAM</span></span></div>
      <div className="sidebar-label">WORKSPACE</div><a href="#/" className={`sidebar-item ${!selectedWorkerId ? 'active' : ''}`}>◫ <span>Control room</span></a>
      <div className="sidebar-section"><div className="sidebar-label">FLEET</div>{workers.map(worker => <a key={worker.id} href={`#/${worker.id}`} className={`sidebar-worker ${selectedWorkerId === worker.id ? 'active' : ''}`}><span className={`sidebar-status ${worker.online ? 'on' : ''}`} />{worker.profile?.displayName || worker.id}</a>)}</div>
      <div className="sidebar-footer"><span className="sidebar-status on" /> Broker connected <button onClick={() => { sessionStorage.removeItem('stream-dashboard-password'); setAnswer(''); }} title="Sign out">↪</button></div>
    </aside>
    <main className={`main-content ${selectedWorkerId ? 'detail-mode' : ''}`}><div className="topbar"><div className="topbar-identity"><span className="mobile-brand-mark" aria-hidden="true">▶</span><div className="eyebrow">DASHBOARD / {selectedWorkerId ? `WORKER / ${selectedWorkerId.toUpperCase()}` : 'CONTROL ROOM'}</div></div><div className="admin-topbar-actions"><button className="secondary-button" onClick={() => setShowApiKeys(true)}>API keys</button><button className="icon-button" title="Refresh" aria-label="Refresh dashboard" onClick={() => void refresh()}><Icon name="refresh" /></button></div></div>
      <nav className="mobile-nav" aria-label="Stream workers"><a href="#/" className={!selectedWorkerId ? 'active' : ''}>All workers</a>{workers.map(worker => <a key={worker.id} href={`#/${worker.id}`} className={selectedWorkerId === worker.id ? 'active' : ''}>{worker.profile?.displayName || worker.id}</a>)}</nav>
      {selectedWorkerId ? <div className="detail-view">
        <section className="detail-intro"><div><a href="#/" className="back-link">← All workers</a><div className="eyebrow highlight">PLAYER · {selectedWorkerId.toUpperCase()}</div></div>
          <div className="guild-picker"><label htmlFor="guild-select">SERVER</label><select id="guild-select" value={guildId} onChange={event => setGuildId(event.target.value)}><option value="">Select a server</option>{state?.guilds?.map(guild => <option key={guild.id} value={guild.id}>{guild.name}</option>)}</select></div>
        </section>
        {!state ? <div className="empty-fleet">Connecting to stream workers…</div>
          : selectedWorker ? <WorkerCard key={selectedWorker.id} worker={selectedWorker} guildId={guildId} guilds={state.guilds} channels={channelsFor(selectedWorker)} action={action} searchYoutube={searchYoutube} browseJellyfin={browseJellyfin} artworkAuth={answer} onModal={setModal} busy={busy[selectedWorker.id]} refreshChannels={() => loadWorkerChannels(selectedWorker.id)} expanded />
            : <div className="empty-fleet">Worker “{selectedWorkerId}” is not configured. <a href="#/">View all workers</a></div>}
      </div> : <>
        <section className="page-heading"><div><div className="eyebrow highlight">LIVE OPERATIONS</div><h1>Stream Deck<span className="heading-period">.</span></h1><p>Manage your Discord stream workers and playback queues.</p></div>
          <div className="guild-picker"><label htmlFor="guild-select">SERVER</label><select id="guild-select" value={guildId} onChange={event => setGuildId(event.target.value)}><option value="">Select a server</option>{state?.guilds?.map(guild => <option key={guild.id} value={guild.id}>{guild.name}</option>)}</select></div>
        </section>
        <div className="overview"><div><span className="overview-number">{workers.length}</span><span className="overview-label">WORKERS</span></div><div><span className="overview-number">{workers.filter(worker => worker.online).length}</span><span className="overview-label">ONLINE</span></div><div><span className="overview-number">{workers.filter(worker => worker.status?.current && !worker.status.current.isFiller).length}</span><span className="overview-label">ON AIR</span></div><div className="overview-note"><span className="pulse" /> Auto-refreshing every 5 seconds</div></div>
        <div className="cards-grid">{workers.map(worker => <div key={worker.id}><WorkerCard worker={worker} guildId={guildId} guilds={state.guilds} channels={channelsFor(worker)} action={action} searchYoutube={searchYoutube} browseJellyfin={browseJellyfin} artworkAuth={answer} onModal={setModal} busy={busy[worker.id]} refreshChannels={() => loadWorkerChannels(worker.id)} /></div>)}</div>
        {!workers.length && <div className="empty-fleet">No stream workers configured or connected.</div>}
      </>}
      <footer>{brandTitle} STREAM DECK <span>·</span> Persistent Go Live control</footer>
    </main>
    {showApiKeys && <ApiKeysModal close={() => setShowApiKeys(false)} request={(route, options) => api(answer, route, options)} />}
    {modal?.kind === 'schedule' && <ScheduleModal worker={workers.find(worker => worker.id === modal.worker.id) || modal.worker} close={() => setModal(null)} request={scheduleRequest} channels={channelsFor(workers.find(worker => worker.id === modal.worker.id) || modal.worker)} ChannelPicker={ChannelPicker} loadChannels={() => loadWorkerChannels(modal.worker.id)} />}
    {modal && modal.kind !== 'schedule' && <Modal key={`${modal.kind}-${modal.worker.id}`} modal={modal} close={() => setModal(null)} action={action} guildId={guildId} />}
  </div>;
}

export default function App() { return publicId ? <PublicWorkerPage /> : <AdminApp />; }
