/**
 * Browser implementation of `@hermes/plugin-sdk` for the real-plugin harness.
 *
 * This is a stub only in the sense that it implements the SDK surface in the
 * page (React hooks + host + rest); the page itself is the real
 * `desktop/plugin.js`, bundled by esbuild and mounted with real React.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { createApi } from './fake-api.js'

export const ROUTES_AREA = 'routes'
export const SIDEBAR_NAV_AREA = 'sidebar.nav'
export const PALETTE_AREA = 'palette'
export const STATUSBAR_AREAS = { left: 'statusBar.left', right: 'statusBar.right' }

export const host = {
  navigate: route => {
    window.__BF_NAVIGATED__ = route
  },
  notify: payload => {
    window.__BF_NOTES__ = window.__BF_NOTES__ || []
    window.__BF_NOTES__.push(payload)
  },
  request: async () => {
    throw new Error('harness: host.request must not be used by the page')
  },
  state: { activeSessionId: { get: () => null } }
}

let API = null
const queryRegistry = new Map()
let queryVersion = 0

export function __configure(scenario) {
  API = createApi(scenario)
  window.__BF_API__ = API
  window.__BF_CALLS__ = API.calls
  window.__BF_SCENARIO__ = scenario
  return API
}

function keyOf(queryKey) {
  return JSON.stringify(Array.isArray(queryKey) ? queryKey : [queryKey])
}

function prefixOf(queryKey) {
  return keyOf(queryKey).replace(/\]$/, '')
}

function subscribe(key, run) {
  let set = queryRegistry.get(key)
  if (!set) {
    set = new Set()
    queryRegistry.set(key, set)
  }
  set.add(run)
  return () => {
    set.delete(run)
    if (set.size === 0) queryRegistry.delete(key)
  }
}

export function __invalidate(queryKey) {
  const prefix = prefixOf(queryKey)
  const runs = []
  for (const [key, set] of queryRegistry) {
    if (key.startsWith(prefix)) runs.push(...set)
  }
  for (const run of runs) run()
  queryVersion += 1
}

export function useQuery(options) {
  const queryKey = options && options.queryKey
  const enabled = !options || options.enabled !== false
  const refetchInterval = options ? options.refetchInterval : undefined
  const key = keyOf(queryKey)
  const [state, setState] = useState({ data: undefined, error: null, loading: enabled })
  const execRef = useRef(null)

  useEffect(() => {
    if (!enabled) {
      setState({ data: undefined, error: null, loading: false })
      return undefined
    }
    let active = true
    const exec = async () => {
      try {
        const data = await options.queryFn()
        if (active) setState({ data, error: null, loading: false })
      } catch (error) {
        if (active) setState(current => ({ data: current.data, error, loading: false }))
      }
    }
    execRef.current = exec
    exec()
    const unsubscribe = subscribe(key, exec)
    let timer = null
    if (refetchInterval) timer = setInterval(exec, refetchInterval)
    return () => {
      active = false
      unsubscribe()
      if (timer) clearInterval(timer)
    }
    // queryFn is stable in this page; key/enabled/interval are the real inputs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled, refetchInterval])

  const refetch = useCallback(() => {
    if (execRef.current) return execRef.current()
    return Promise.resolve()
  }, [])

  return {
    data: state.data,
    isLoading: state.loading && state.data === undefined,
    isPending: state.loading,
    isFetching: state.loading,
    isError: Boolean(state.error),
    error: state.error,
    refetch
  }
}

export function useMutation(options) {
  const [state, setState] = useState({ data: undefined, error: null, isPending: false, variables: undefined })
  const mounted = useRef(true)
  const onSuccessRef = useRef(options ? options.onSuccess : null)
  const onErrorRef = useRef(options ? options.onError : null)
  onSuccessRef.current = options ? options.onSuccess : null
  onErrorRef.current = options ? options.onError : null

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const mutate = (variables, callbacks = {}) => {
    setState({ data: undefined, error: null, isPending: true, variables })
    return Promise.resolve()
      .then(() => options.mutationFn(variables))
      .then(data => {
        if (!mounted.current) return data
        setState({ data, error: null, isPending: false, variables })
        if (onSuccessRef.current) onSuccessRef.current(data, variables)
        if (callbacks.onSuccess) callbacks.onSuccess(data, variables)
        return data
      })
      .catch(error => {
        if (!mounted.current) return undefined
        setState({ data: undefined, error, isPending: false, variables })
        if (onErrorRef.current) onErrorRef.current(error, variables)
        if (callbacks.onError) callbacks.onError(error, variables)
        return undefined
      })
  }

  const mutateAsync = variables => mutate(variables)
  const reset = () => setState({ data: undefined, error: null, isPending: false, variables: undefined })

  return { ...state, data: state.data, error: state.error, isPending: state.isPending, variables: state.variables, mutate, mutateAsync, reset }
}

export function useQueryClient() {
  return {
    invalidateQueries: async arg => {
      __invalidate(arg && arg.queryKey ? arg.queryKey : [])
    },
    setQueryData: () => {},
    getQueryData: () => undefined
  }
}

export function rest(path, options) {
  if (!API) return Promise.reject(new Error('harness API not configured'))
  return API.request(path, options)
}

export const __rest = rest
export const __queryVersion = () => queryVersion
