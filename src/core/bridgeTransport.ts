// Native DOM form + hidden iframe transport layer (zero Fetch API / zero XMLHttpRequest)

export const CRYPTO_BRIDGE_NAME = 'hs-crypto-bridge-frame';
export const STATE_BRIDGE_NAME = 'hs-state-bridge-frame';

export function submitHiddenFormPost(
  actionUrl: string,
  targetFrameName: string,
  fields: Record<string, string>
): void {
  const form = document.createElement('form');
  form.method = 'POST';
  form.action = actionUrl;
  form.target = targetFrameName;
  form.style.display = 'none';

  for (const [name, value] of Object.entries(fields)) {
    const input = document.createElement('input');
    input.type = 'hidden';
    input.name = name;
    input.value = value;
    form.appendChild(input);
  }

  document.body.appendChild(form);
  form.submit();
  form.remove();
}

export function buildGetProxyUrl(
  sessionId: string,
  encryptedToken: string,
  tabId: string,
  cacheBuster?: number
): string {
  const params = new URLSearchParams({
    sid: sessionId,
    u: encryptedToken,
    tab: tabId,
  });
  if (cacheBuster !== undefined) {
    params.set('r', String(cacheBuster));
  }
  return `/proxy?${params.toString()}`;
}

export function buildGetProxyAssetUrl(
  sessionId: string,
  encryptedToken: string
): string {
  const params = new URLSearchParams({
    sid: sessionId,
    u: encryptedToken,
  });
  return `/proxy/asset?${params.toString()}`;
}
