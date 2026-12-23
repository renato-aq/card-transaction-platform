// URLs of the APIs, read from the service discovery variables that the AppHost injects through WithReference
// (services__<resource>__<endpoint>__<index>). Outside Aspire they can be set by hand with -e.
function serviceUrl(resource) {
  const name = `services__${resource}__http__0`;
  const url = __ENV[name];
  if (!url) {
    throw new Error(
      `Missing environment variable ${name} with the URL of ${resource}. ` +
        'Start this scenario from the Aspire dashboard, or pass it with -e when running k6 by hand.',
    );
  }
  return url.replace(/\/+$/, '');
}

export const authorizationApiUrl = serviceUrl('authorization-api');
export const ledgerApiUrl = serviceUrl('ledger-api');
