/**
 * @internal Ratel's run container: Ratel sets `RATEL_SECRET_NAMES` (empty when there are no
 * secrets) and `RATEL_BASE_URL` in the container of each run and smoke check. A local process with
 * only `RATEL_BASE_URL` and `RATEL_API_KEY` set is not one, nor is `ratel run --local`, which never
 * sets `RATEL_BASE_URL`.
 */
export function inRatelRunContainer(): boolean {
  return process.env.RATEL_SECRET_NAMES !== undefined && !!process.env.RATEL_BASE_URL?.trim();
}
