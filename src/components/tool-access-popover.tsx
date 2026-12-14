'use client';

import { useState, useRef, useEffect, useCallback, useLayoutEffect, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Loader2, Minus, Plus, Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  filterToolAccessCategories,
  formatToolAccessSummary,
  getCategoryTriState,
  normalizeToolSelection,
  toggleCategoryTools,
  toggleSingleTool,
  type ToolAccessCategory,
  type TriState,
} from '@/lib/tool-access-groups';
import type { GateableToolKey } from '@/lib/rbac';

interface ToolAccessPopoverProps {
  userName: string;
  isAdmin: boolean;
  disabled?: boolean;
  selectedTools: string[];
  /**
   * Called whenever the user toggles a tool or category.
   * For auto-save flows, return a Promise that resolves on save or rejects with an Error.
   */
  onChange: (nextTools: GateableToolKey[]) => void | Promise<void>;
  /** Controls trigger style: concise table cell pill or modal "+ Manage Tools" button. */
  variant?: 'cell' | 'button';
  /** Controls footer copy ("Auto-saves instantly" vs "Applies on create"). */
  saveMode?: 'auto' | 'draft';
}

const POPOVER_WIDTH = 336;
const POPOVER_EST_HEIGHT = 430;
const VIEWPORT_MARGIN = 12;

function TriStateCheckbox({
  state,
  disabled,
  ariaLabel,
  onClick,
}: {
  state: TriState;
  disabled?: boolean;
  ariaLabel: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={state === 'indeterminate' ? 'mixed' : state === 'checked'}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={onClick}
      className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--rs-primary-300) disabled:cursor-not-allowed disabled:opacity-50 ${
        state === 'checked'
          ? 'border-(--rs-primary-500) bg-(--rs-primary-500) text-white'
          : state === 'indeterminate'
            ? 'border-(--rs-neutral-grey-400) bg-(--rs-neutral-grey-400) text-white'
            : 'border-(--rs-neutral-grey-300) bg-white hover:border-(--rs-neutral-grey-400)'
      }`}
    >
      {state === 'checked' && <Check className="h-3 w-3 stroke-[3]" />}
      {state === 'indeterminate' && <Minus className="h-3 w-3 stroke-[3]" />}
    </button>
  );
}

export function ToolAccessPopover({
  userName,
  isAdmin,
  disabled = false,
  selectedTools,
  onChange,
  variant = 'cell',
  saveMode = 'auto',
}: ToolAccessPopoverProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [coords, setCoords] = useState<{ top: number; left: number; placement: 'bottom' | 'top' }>({
    top: 0,
    left: 0,
    placement: 'bottom',
  });

  const normalized = useMemo(() => normalizeToolSelection(selectedTools), [selectedTools]);
  const selectedSet = useMemo(() => new Set<string>(normalized), [normalized]);
  const filteredCategories = useMemo(() => filterToolAccessCategories(query), [query]);

  const updatePosition = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const popHeight = popoverRef.current?.offsetHeight || POPOVER_EST_HEIGHT;
    const spaceBelow = window.innerHeight - rect.bottom - VIEWPORT_MARGIN;
    const spaceAbove = rect.top - VIEWPORT_MARGIN;
    const placement: 'bottom' | 'top' = spaceBelow < popHeight && spaceAbove > spaceBelow ? 'top' : 'bottom';
    const rawTop = placement === 'bottom' ? rect.bottom + 6 : rect.top - popHeight - 6;
    const top = Math.max(VIEWPORT_MARGIN, Math.min(rawTop, window.innerHeight - popHeight - VIEWPORT_MARGIN));
    const maxLeft = Math.max(VIEWPORT_MARGIN, window.innerWidth - POPOVER_WIDTH - VIEWPORT_MARGIN);
    const left = Math.max(VIEWPORT_MARGIN, Math.min(rect.left, maxLeft));
    setCoords({ top, left, placement });
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open, updatePosition, query, filteredCategories.length, error]);

  useEffect(() => {
    if (!open) return;
    const onResizeOrScroll = () => updatePosition();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
      }
    };
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      setOpen(false);
    };
    window.addEventListener('resize', onResizeOrScroll);
    window.addEventListener('scroll', onResizeOrScroll, true);
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('mousedown', onPointerDown, true);
    const focusTimer = setTimeout(() => searchInputRef.current?.focus(), 0);
    return () => {
      clearTimeout(focusTimer);
      window.removeEventListener('resize', onResizeOrScroll);
      window.removeEventListener('scroll', onResizeOrScroll, true);
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('mousedown', onPointerDown, true);
    };
  }, [open, updatePosition]);

  const applyUpdate = async (next: GateableToolKey[]) => {
    setError('');
    setSaving(true);
    try {
      await onChange(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update tool access');
    } finally {
      setSaving(false);
    }
  };

  const handleToggleCategory = (category: ToolAccessCategory) => {
    if (saving || disabled) return;
    const next = toggleCategoryTools(category, normalized);
    void applyUpdate(next);
  };

  const handleToggleTool = (toolKey: GateableToolKey) => {
    if (saving || disabled) return;
    const next = toggleSingleTool(toolKey, normalized);
    void applyUpdate(next);
  };

  if (isAdmin) {
    if (variant === 'button') return null;
    return (
      <span
        className="inline-flex items-center rounded-md border border-purple-200 bg-purple-50 px-2 py-0.5 text-xs font-medium text-purple-700 whitespace-nowrap"
        title="Admins always have access to every tool"
      >
        All Tools (Admin)
      </span>
    );
  }

  const summary = formatToolAccessSummary(normalized);
  const hasTools = normalized.length > 0;
  const displayName = userName.trim() || 'New User';
  const activeCountLabel = `${normalized.length} ${normalized.length === 1 ? 'tool' : 'tools'} active`;

  const handleToggleOpen = () => {
    if (disabled) return;
    setError('');
    setQuery('');
    setOpen((prev) => !prev);
  };

  return (
    <>
      {variant === 'cell' ? (
        <button
          ref={triggerRef}
          type="button"
          disabled={disabled}
          onClick={handleToggleOpen}
          aria-expanded={open}
          aria-haspopup="dialog"
          className={`inline-flex max-w-[220px] items-center gap-1 rounded-md border px-2 py-0.5 text-xs font-medium transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-50 ${
            open
              ? 'border-(--rs-primary-500) bg-(--rs-primary-50) text-(--rs-primary-700) ring-2 ring-(--rs-primary-100)'
              : hasTools
                ? 'border-(--rs-neutral-grey-200) bg-(--rs-neutral-grey-50) text-(--rs-neutral-grey-700) hover:border-(--rs-primary-300) hover:bg-(--rs-primary-50)/50'
                : 'border-transparent bg-transparent px-1 text-(--rs-neutral-grey-400) hover:border-(--rs-neutral-grey-200) hover:bg-(--rs-neutral-grey-50) hover:text-(--rs-neutral-grey-600)'
          }`}
          title={`Manage tool access for ${displayName}`}
        >
          <span className="truncate">{summary}</span>
          {open && <ChevronDown className="h-3 w-3 shrink-0 text-(--rs-primary-600)" />}
        </button>
      ) : (
        <button
          ref={triggerRef}
          type="button"
          disabled={disabled}
          onClick={handleToggleOpen}
          aria-expanded={open}
          aria-haspopup="dialog"
          className="inline-flex items-center gap-1 rounded-lg border border-(--rs-neutral-grey-200) bg-white px-2.5 py-1 text-xs font-medium text-(--rs-neutral-grey-700) hover:border-(--rs-primary-300) hover:bg-(--rs-primary-50)/50 hover:text-(--rs-primary-700) transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Plus className="h-3.5 w-3.5" />
          Manage Tools
        </button>
      )}

      {open && typeof document !== 'undefined' && createPortal(
        <div
          ref={popoverRef}
          role="dialog"
          aria-label={`${displayName} • Manage Tool Access`}
          style={{ top: coords.top, left: coords.left, width: POPOVER_WIDTH }}
          data-placement={coords.placement}
          className="fixed z-[70] flex flex-col rounded-xl border border-(--rs-neutral-grey-200) bg-white shadow-xl"
        >
          {/* Header */}
          <div className="border-b border-(--rs-neutral-grey-100) px-4 pt-3.5 pb-3">
            <h3 className="text-sm font-semibold text-(--rs-neutral-grey-900) truncate">
              {displayName} • Manage Tool Access
            </h3>
            <p className="mt-0.5 text-xs text-(--rs-neutral-grey-500)">
              Custom tools on top of role
            </p>
          </div>

          {/* Inline Search */}
          <div className="px-3.5 pt-3 pb-2">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-(--rs-neutral-grey-400)" />
              <input
                ref={searchInputRef}
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search tools..."
                aria-label="Search tools"
                className="w-full rounded-lg border border-(--rs-neutral-grey-200) bg-(--rs-neutral-grey-50)/60 py-1.5 pr-3 pl-8 text-xs text-(--rs-neutral-grey-800) placeholder:text-(--rs-neutral-grey-400) outline-none focus:border-(--rs-primary-400) focus:bg-white focus:ring-2 focus:ring-(--rs-primary-100)"
              />
            </div>
          </div>

          {error && (
            <div className="mx-3.5 mb-2 rounded-md border border-red-200 bg-red-50 px-2.5 py-1.5 text-xs text-red-700">
              {error}
            </div>
          )}

          {/* Indented Category & Tool Tree */}
          <div className="max-h-72 overflow-y-auto px-3 pb-2 space-y-2">
            {filteredCategories.map((category) => {
              const { state, selectedCount, totalCount } = getCategoryTriState(category, selectedSet);
              return (
                <div key={category.key} className="space-y-0.5">
                  <div className="flex items-center gap-2 rounded-md px-1.5 py-1 hover:bg-(--rs-neutral-grey-50)">
                    <TriStateCheckbox
                      state={state}
                      disabled={saving}
                      ariaLabel={`Toggle all tools in ${category.label}`}
                      onClick={() => handleToggleCategory(category)}
                    />
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => handleToggleCategory(category)}
                      className="flex flex-1 items-center gap-1.5 text-left text-[11px] font-bold uppercase tracking-wider text-(--rs-neutral-grey-600) cursor-pointer disabled:cursor-not-allowed"
                    >
                      <span>{category.heading}</span>
                      {selectedCount > 0 && (
                        <span className="font-semibold text-(--rs-neutral-grey-400) normal-case tracking-normal">
                          ({selectedCount} of {totalCount})
                        </span>
                      )}
                    </button>
                  </div>

                  <div className="space-y-0.5 pl-6">
                    {category.tools.map((tool) => {
                      const checked = selectedSet.has(tool.key);
                      return (
                        <label
                          key={tool.key}
                          className={`flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-xs transition-colors cursor-pointer ${
                            checked
                              ? 'bg-(--rs-primary-50) text-(--rs-neutral-grey-900) font-medium'
                              : 'text-(--rs-neutral-grey-700) hover:bg-(--rs-neutral-grey-50)'
                          }`}
                        >
                          <span className="flex items-center gap-2.5 min-w-0">
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={saving}
                              onChange={() => handleToggleTool(tool.key)}
                              className="h-3.5 w-3.5 shrink-0 rounded accent-(--rs-primary-500) cursor-pointer disabled:cursor-not-allowed"
                            />
                            <span className="truncate">{tool.label}</span>
                          </span>
                          {checked && (
                            <span className="shrink-0 rounded-full bg-(--rs-primary-100) px-2 py-0.5 text-[10px] font-semibold text-(--rs-primary-700)">
                              Active
                            </span>
                          )}
                        </label>
                      );
                    })}
                  </div>
                </div>
              );
            })}

            {filteredCategories.length === 0 && (
              <p className="py-6 text-center text-xs italic text-(--rs-neutral-grey-400)">
                No tools match &ldquo;{query.trim()}&rdquo;
              </p>
            )}
          </div>

          {/* Footer */}
          <div className="flex items-center justify-between border-t border-(--rs-neutral-grey-100) bg-(--rs-neutral-grey-50)/50 px-3.5 py-2.5 rounded-b-xl">
            <span className="inline-flex items-center gap-1.5 text-[11px] text-(--rs-neutral-grey-500)">
              {saving && <Loader2 className="h-3 w-3 animate-spin text-(--rs-primary-500)" />}
              {saveMode === 'auto'
                ? `Auto-saves instantly • ${activeCountLabel}`
                : `Applies on create • ${activeCountLabel}`}
            </span>
            <Button
              type="button"
              size="sm"
              className="h-7 px-3 text-xs"
              onClick={() => setOpen(false)}
            >
              Done
            </Button>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
