param name string
param location string
param tags object
param environmentId string
param identityId string
param registryServer string
param image string
param secrets array
param env array
@description('true = public HTTPS ingress on port 8080; false = no ingress (background worker).')
param ingressExternal bool
param minReplicas int
param maxReplicas int
param scaleRules array

resource app 'Microsoft.App/containerApps@2025-01-01' = {
  name: name
  location: location
  tags: tags
  identity: { type: 'UserAssigned', userAssignedIdentities: { '${identityId}': {} } }
  properties: {
    environmentId: environmentId
    configuration: {
      activeRevisionsMode: 'Single'
      secrets: secrets
      registries: [{ server: registryServer, identity: identityId }]
      ingress: ingressExternal
        ? { external: true, targetPort: 8080, transport: 'auto', allowInsecure: false }
        : null
    }
    template: {
      containers: [
        {
          name: 'app'
          image: image
          env: env
          resources: { cpu: json('0.5'), memory: '1Gi' }
          probes: ingressExternal
            ? [
                { type: 'Liveness', httpGet: { path: '/healthz', port: 8080 }, periodSeconds: 30 }
                { type: 'Readiness', httpGet: { path: '/healthz', port: 8080 }, periodSeconds: 10 }
              ]
            : []
        }
      ]
      scale: { minReplicas: minReplicas, maxReplicas: maxReplicas, rules: scaleRules }
    }
  }
}

output fqdn string = ingressExternal ? app.properties.configuration.ingress.fqdn : ''
