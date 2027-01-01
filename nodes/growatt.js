module.exports = function(RED) {
  const api = require('growatt');

  function GrowattNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;
    node.confignode = RED.nodes.getNode(config.confignode);

    if (!node.confignode) {
      node.log("No configuration found.");
      return;
    }

    let growatt = undefined;
    let serverUrl = undefined;
    const maxRetries = 2;
    const retryDelayMs = 1000;
    let loginPromise;
    let authenticated = false;
    const activeRequests = new Set();

    function normalizeServer(server) {
       const value = (server || "server.growatt.com").trim();
        return /^https?:\/\//i.test(value) ? value : `https://${value}`;
    }

    async function ensureAPI() {

      const url = normalizeServer(node.confignode.server);
      
      if (growatt !== undefined && serverUrl === url) {
        return;
      }

      node.log("Growatt server: " + url);
      growatt = new api({server: url});
      serverUrl = url;
      authenticated = false;
    }

    async function ensureLogin() {

      ensureAPI();

      if (authenticated) {
        return;
      }

      if (!loginPromise) {
        loginPromise = growatt.login(node.confignode.username, node.confignode.password)
          .then(result => {
            authenticated = true;
            node.log('Growatt login succeeded for user: ' + node.confignode.username);
            return result;
          })
          .finally(() => {
            loginPromise = undefined;
          });
      }

      await loginPromise;
    }

    function getOptions() {
      const options = {
        plantData: config.optionplantdata,
        deviceData: config.optiondevicedata,
        weather: config.optionweather,
        totalData: config.optiontotaldata,
        statusData: config.optionstatusdata,
        deviceType: config.optiondevicetyp,
        historyLast: config.optionhistorylast,
        historyAll: config.optionhistoryall
      };

      if (config.optionplantid !== "") {
        options.plantId = config.optionplantid;
      }

      return options;
    }

    function isAuthenticationError(error) {
      const status = error && error.response && error.response.status;
      if (status === 401 || status === 403) {
        return true;
      }

      // The Growatt library reports redirected unauthenticated requests with
      // an errorMess path. Also recognize explicit auth/session messages from
      // the server, while leaving unrelated API and network errors alone.
      const responseData = error && error.response && error.response.data;
      const message = [
        error && error.message,
        typeof responseData === 'string' ? responseData : JSON.stringify(responseData || '')
      ].join(' ');

      return /errorMess|unauthori[sz]ed|authentication required|not authenticated|session[^.\n]*(expired|invalid)|(?:expired|invalid)[^.\n]*session|please\s+log\s*in/i.test(message);
    }

    async function pullData(send, done) {
      try {
        await ensureLogin();

        let data;
        for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
          try {
            data = await growatt.getAllPlantData(getOptions());
            break;
          } catch (error) {
            if (attempt === maxRetries) {
              throw error;
            }

            if (!isAuthenticationError(error)) {
              throw error;
            }

            // A failed request may mean the server-side session has expired.
            // Re-authenticate only for errors identified as authentication
            // failures, then retry the request.
            authenticated = false;
            growatt.connected = false;
            await new Promise(resolve => setTimeout(resolve, retryDelayMs));
            await ensureLogin();
          }
        }

        send({
          _msgid: RED.util.generateId(),
          payload: data
        });
        if (done) {
          done();
        }
      } catch (error) {
        const message = error && error.message ? error.message : String(error);
        if (done) {
          node.warn(`Growatt request failed: ${message}`);
          done(error);
        } else {
          node.error(error);
        }
      }
    }

    node.on('input', function(msg, send, done) {
      const request = pullData(send, done);
      activeRequests.add(request);
      request.finally(() => activeRequests.delete(request));
    });

    node.on('close', function(removed, done) {
      // Let active inputs finish before logging out during node shutdown.
      Promise.allSettled([...activeRequests])
        .then(() => authenticated ? growatt.logout() : undefined)
        .catch(error => node.error(error))
        .finally(() => {
          if (done) {
            done();
          }
        });
    });
  }

  RED.nodes.registerType("growatt", GrowattNode);
};
