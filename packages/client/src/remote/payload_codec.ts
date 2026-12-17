import { NacosValidationError } from '../common/errors';
const localIp: string = require('address').ip();

export interface Payload {
  metadata: {
    type: string;
    clientIp: string;
    headers: { [key: string]: string };
  };
  body: {
    value: Buffer;
    typeUrl: string;
  };
}

export interface MessageFns<T> {
  fromJSON(object: any): T;
  toJSON(message: T): unknown;
}

function loadSdkProto(): { [key: string]: MessageFns<any> } {
  try {
    const common = require('@nacos-group/sdk-proto/src/common/common');
    const namingReq = require('@nacos-group/sdk-proto/src/naming/naming_request');
    const namingRes = require('@nacos-group/sdk-proto/src/naming/naming_response');
    const cfgReq = require('@nacos-group/sdk-proto/src/config/config_request');
    const cfgRes = require('@nacos-group/sdk-proto/src/config/config_response');
    return {
      // Common
      ConnectionSetupRequest: common.ConnectionSetupRequest,
      ServerCheckRequest: common.ServerCheckRequest,
      ServerCheckResponse: common.ServerCheckResponse,
      HealthCheckRequest: common.HealthCheckRequest,
      HealthCheckResponse: common.HealthCheckResponse,
      ConnectResetRequest: common.ConnectResetRequest,
      ConnectResetResponse: common.ConnectResetResponse,
      SetupAckRequest: common.SetupAckRequest,
      SetupAckResponse: common.SetupAckResponse,
      ClientDetectionRequest: common.ClientDetectionRequest,
      ClientDetectionResponse: common.ClientDetectionResponse,
      PushAckRequest: common.PushAckRequest,
      ErrorResponse: common.ErrorResponse,
      // Naming
      InstanceRequest: namingReq.InstanceRequest,
      InstanceResponse: namingRes.InstanceResponse,
      ServiceQueryRequest: namingReq.ServiceQueryRequest,
      QueryServiceResponse: namingRes.QueryServiceResponse,
      SubscribeServiceRequest: namingReq.SubscribeServiceRequest,
      SubscribeServiceResponse: namingRes.SubscribeServiceResponse,
      ServiceListRequest: namingReq.ServiceListRequest,
      ServiceListResponse: namingRes.ServiceListResponse,
      NotifySubscriberRequest: namingReq.NotifySubscriberRequest,
      NotifySubscriberResponse: namingRes.NotifySubscriberResponse,
      PersistentInstanceRequest: namingReq.PersistentInstanceRequest,
      BatchInstanceRequest: namingReq.BatchInstanceRequest,
      BatchInstanceResponse: namingRes.BatchInstanceResponse,
      // Config
      ConfigQueryRequest: cfgReq.ConfigQueryRequest,
      ConfigQueryResponse: cfgRes.ConfigQueryResponse,
      ConfigPublishRequest: cfgReq.ConfigPublishRequest,
      ConfigPublishResponse: cfgRes.ConfigPublishResponse,
      ConfigRemoveRequest: cfgReq.ConfigRemoveRequest,
      ConfigRemoveResponse: cfgRes.ConfigRemoveResponse,
      ConfigBatchListenRequest: cfgReq.ConfigBatchListenRequest,
      ConfigChangeBatchListenResponse: cfgRes.ConfigChangeBatchListenResponse,
      ConfigChangeNotifyRequest: cfgReq.ConfigChangeNotifyRequest,
      ConfigChangeNotifyResponse: cfgRes.ConfigChangeNotifyResponse,
    };
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    throw new Error(`@nacos-group/sdk-proto failed to load: ${reason}`);
  }
}

export class PayloadCodec {
  private registry: Map<string, MessageFns<any>> = new Map();

  constructor() {
    this.registerDefaults();
  }

  private registerDefaults(): void {
    const types = loadSdkProto();
    for (const [name, fns] of Object.entries(types)) {
      if (fns) {
        this.registerType(name, fns);
      }
    }

    // Nacos sends SetupAckRequest only when ConnectionSetupRequest.abilityTable is
    // present on the wire. ts-proto omits empty maps, so keep the empty table.
    const setup = types.ConnectionSetupRequest;
    if (setup) {
      this.registerType('ConnectionSetupRequest', {
        ...setup,
        toJSON(message: any) {
          const json = setup.toJSON(message) as Record<string, unknown>;
          if (json.abilityTable === undefined) {
            json.abilityTable = {};
          }
          return json;
        },
      });
    }

    // The server treats a missing `instances` field as null and NPEs; an explicit
    // empty list is the documented "clear the published set" request. ts-proto
    // omits arrays when empty, so keep the field on the wire.
    const batch = types.BatchInstanceRequest;
    if (batch) {
      this.registerType('BatchInstanceRequest', {
        ...batch,
        toJSON(message: any) {
          const json = batch.toJSON(message) as Record<string, unknown>;
          if (json.instances === undefined) {
            json.instances = [];
          }
          return json;
        },
      });
    }
  }

  registerType(name: string, fns: MessageFns<any>): void {
    this.registry.set(name, fns);
  }

  encode(message: any, type: string, headers?: { [key: string]: string }): Payload {
    const fns = this.registry.get(type);
    if (!fns) {
      throw new NacosValidationError(`Unknown payload type "${type}"`);
    }
    const jsonObj = fns.toJSON(message);
    const jsonStr = JSON.stringify(jsonObj);
    return {
      metadata: {
        type,
        clientIp: localIp,
        headers: headers || {},
      },
      body: {
        value: Buffer.from(jsonStr, 'utf8'),
        typeUrl: '',
      },
    };
  }

  decode(payload: Payload): { type: string; body: any } {
    const type = payload.metadata.type;
    const raw = JSON.parse(payload.body.value.toString('utf8'));
    const fns = this.registry.get(type);
    if (!fns) {
      throw new NacosValidationError(`Unknown payload type "${type}"`);
    }
    const body = fns.fromJSON(raw);
    if (
      (type === 'NotifySubscriberRequest' ||
        type === 'SubscribeServiceResponse' ||
        type === 'QueryServiceResponse') &&
      raw.serviceInfo &&
      body.serviceInfo &&
      !Array.isArray(raw.serviceInfo.hosts)
    ) {
      if (Object.prototype.hasOwnProperty.call(raw.serviceInfo, 'hosts')) {
        body.serviceInfo.hosts = raw.serviceInfo.hosts;
      } else {
        delete body.serviceInfo.hosts;
      }
    }
    return { type, body };
  }
}
