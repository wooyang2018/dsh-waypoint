/**
 * The remote model catalogue for one host.
 *
 * Settings folds this away because a gateway that advertises fifty models is a
 * reference, not the task the page is opened for. It was the last band inside the host
 * card's inline JSX, and the only part of that card whose state (which host's
 * catalogue is open, which provider shows every id) belongs to nothing else.
 *
 * The list itself is cached per host for the lifetime of the page, in the Map the
 * panel owns: collapsing and re-expanding a card must not refetch a reference list
 * that cannot have changed while the page was open.
 *
 * @module dsh-waypoint/client/panel-models
 */
import { useEffect, useRef, useState } from 'react'
import type { ModelCatalogResult } from '@dsh-waypoint/protocol'
import type { HostView } from '../hosts/types.ts'
import type { HostsApi } from './api.ts'
import { fill } from './fill.ts'
import type { Translate } from './locale.ts'
import { ChevronIcon } from './panel-icons.tsx'
import { localizedError } from './errors.ts'

/** How many model ids a collapsed provider group lists before "show all". */
const MODEL_CHIP_LIMIT = 12

/**
 * Render this host's remote catalogue, loading it on first expansion.
 *
 * @param props - the host, its API, the translator, whether it is connected, and the
 *   page-lifetime cache shared with every other card.
 * @returns the band, or nothing when the host has no catalogue to show.
 */
export function ModelSection({ api, t, host, connected, cache }: {
  readonly api: HostsApi
  readonly t: Translate
  readonly host: HostView
  readonly connected: boolean
  readonly cache: Map<string, ModelCatalogResult>
}): JSX.Element | null {
  const [catalog, setCatalog] = useState<ModelCatalogResult | undefined>(() => cache.get(host.id))
  const [error, setError] = useState<string | undefined>()
  const [open, setOpen] = useState(false)
  const [all, setAll] = useState<Record<string, boolean | undefined>>({})
  const loading = useRef(false)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  useEffect(() => {
    if (!connected || catalog !== undefined || loading.current) return
    loading.current = true
    void (async () => {
      try {
        const fetched = await api.modelCatalog(host.id)
        cache.set(host.id, fetched)
        if (mounted.current) setCatalog(fetched)
      } catch (failure) {
        if (mounted.current) {
          setError(localizedError(t, failure, t('error.agentUnavailable')))
        }
      } finally {
        loading.current = false
      }
    })()
  }, [api, cache, catalog, connected, host.id])
  if (catalog === undefined) {
    return error === undefined
      ? null
      : (
        <section className="dshwp-group">
          <div className="dshwp-group-head"><h4 className="dshwp-group-title">{t('settings.groupModels')}</h4></div>
          <div className="dshwp-group-body"><p className="dshwp-empty" role="alert">{error}</p></div>
        </section>
      )
  }
  const total = catalog.groups.reduce((count, group) => count + group.models.length, 0)
  return (
    <section className="dshwp-group">
      <div className="dshwp-group-head">
        {catalog.groups.length === 0
          ? <h4 className="dshwp-group-title">{t('settings.groupModels')}</h4>
          : (
            <button
              type="button"
              className="dshwp-models-toggle"
              aria-expanded={open}
              onClick={() => {
                setOpen(current => !current)
              }}
            >
              <span className="dshwp-group-title">{t('settings.groupModels')}</span>
              <span className="dshwp-hint">
                {fill(t, 'settings.remoteModelsSummary', {
                  providers: String(catalog.groups.length),
                  models: String(total),
                })}
              </span>
              <ChevronIcon open={open} />
            </button>
          )}
      </div>
      <div className="dshwp-group-body">
        {catalog.groups.length === 0 && (
          <p className="dshwp-empty">{t('settings.remoteModelsEmpty')}</p>
        )}
        {open && catalog.groups.map(group => {
          const key = `${host.id}:${group.id}`
          const every = all[key] === true
          const shown = every ? group.models : group.models.slice(0, MODEL_CHIP_LIMIT)
          return (
            <div key={group.id} className="dshwp-model-group">
              <div className="dshwp-model-head">
                <strong>{group.name}</strong>
                <code className="dshwp-model-id">{group.id}</code>
              </div>
              <div className="dshwp-chip-list">
                {shown.map(model => (
                  <code key={model.id} className="dshwp-chip">{model.id}</code>
                ))}
                {group.models.length > MODEL_CHIP_LIMIT && (
                  <button
                    type="button"
                    className="dshwp-chip dshwp-chip-more"
                    onClick={() => {
                      setAll(current => ({ ...current, [key]: current[key] !== true }))
                    }}
                  >
                    {every
                      ? t('settings.showFewerModels')
                      : fill(t, 'settings.showAllModels', { count: String(group.models.length) })}
                  </button>
                )}
              </div>
            </div>
          )
        })}
        {catalog.failures.map(failure => (
          <p key={failure.id} className="dshwp-detail" role="status">
            {failure.name}: {failure.message}
          </p>
        ))}
      </div>
    </section>
  )
}
