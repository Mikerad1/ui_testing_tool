const { default: api, assumeTrustedRoute, fetch: forgeFetch } = require('@forge/api');
const { kvs, MetadataField } = require('@forge/kvs');
const { createForgeContextProducer } = require('./dist/producer.cjs');

exports.gather = async event => {
  try {
    const policy = JSON.parse(process.env.UMB_FORGE_CONTEXT_POLICY ?? '{}');
    const handle = createForgeContextProducer({
      policy, bearer: process.env.UMB_FORGE_CONTEXT_BEARER ?? '',
      azureDevOpsToken: process.env.UMB_FORGE_ADO_READ_TOKEN ?? '',
    }, {
      requestJira: path => api.asApp().requestJira(assumeTrustedRoute(path), { headers: { Accept: 'application/json' } }),
      adoFetch: forgeFetch,
      receipts: {
        async get(key) {
          const receipt = await kvs.getSecret('ctx-result:' + key, { metadataFields: [MetadataField.EXPIRE_TIME] });
          return receipt && Date.parse(receipt.expireTime) > Date.now() ? receipt.value : undefined;
        },
        async claim(key) {
          const lease = 'ctx-lease:' + key;
          try {
            await kvs.set(lease, true, { keyPolicy: 'FAIL_IF_EXISTS', ttl: { value: 35, unit: 'SECONDS' } });
            return true;
          } catch (error) {
            const existing = await kvs.get(lease, { metadataFields: [MetadataField.EXPIRE_TIME] });
            if (existing?.value === true && Date.parse(existing.expireTime) > Date.now()) return false;
            throw error;
          }
        },
        release: key => kvs.delete('ctx-lease:' + key),
        put: (key, response) => kvs.setSecret('ctx-result:' + key, response, { ttl: { value: 24, unit: 'HOURS' } }),
      },
    });
    return await handle(event);
  } catch {
    return { statusCode: 503, headers: { 'Content-Type': ['application/json'], 'Cache-Control': ['no-store'] }, body: '{"error":"connector_unavailable"}' };
  }
};
