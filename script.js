// ✅ Connect to backend socket
const socket = io("https://socket.nextchat.cc", {
  path: "/socket.io",
  transports: ["websocket", "polling"]
});

// ✅ Initialize map (center Kathmandu as example)
const map = L.map("map").setView([27.6932, 85.324], 13);

// ✅ Clean, minimal basemap (roads only, light style)
L.tileLayer("https://cartodb-basemaps-a.global.ssl.fastly.net/light_all/{z}/{x}/{y}{r}.png", {
  attribution: '&copy; <a href="https://www.openstreetmap.org/">OSM</a> contributors &copy; <a href="https://carto.com/">CARTO</a>',
  subdomains: "abcd",
  maxZoom: 20
}).addTo(map);

const markers = {};
const liveData = {}; // latest data keyed by junction name (UPPERCASE)
let junctionsList = []; // loaded from junctions.json

/* --------------------------
   Helpers for popup markup
   -------------------------- */
function formatCountdown(n) {
  const v = Math.max(0, parseInt(n) || 0);
  return String(v).padStart(3, '0');
}

function generatePopupHtml(data) {
  const junctionName = (data.junction || '').toUpperCase();
  const light = (data.light || 'UNKNOWN').toUpperCase();
  const countdown = formatCountdown(data.countdown);

  return `
    <div class="traffic-popup traffic-${light}">
      <div class="traffic-bubble">
        <div class="traffic-dot"></div>
        <div class="traffic-count">${countdown}</div>
      </div>
      <div class="traffic-title">${junctionName}</div>
    </div>
  `;
}

/* --------------------------
   Distance util
   -------------------------- */
function getDistanceKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * Math.PI / 180) *
    Math.cos(lat2 * Math.PI / 180) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return R * (2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

/* --------------------------
   Load junctions + markers
   -------------------------- */
fetch("junctions.json")
  .then(res => res.json())
  .then(junctions => {
    junctionsList = junctions;

    junctions.forEach(j => {
      const name = (j.name || "").toUpperCase();
      const marker = L.marker(j.coords).addTo(map);
      marker.bindPopup("⏳ Waiting for live data...");
      markers[name] = marker;

      marker.on("click", () => {
        const data = liveData[name] || { junction: name, light: 'UNKNOWN', countdown: 0 };
        marker.setPopupContent(generatePopupHtml(data)).openPopup();
      });
    });

    // ✅ Search + suggestions
    const searchInput = document.getElementById("search-input");
    const suggestionsBox = document.getElementById("suggestions");

    searchInput.addEventListener("input", () => {
      const value = searchInput.value.trim().toLowerCase();
      suggestionsBox.innerHTML = "";
      if (value === "") return;

      const matches = junctions.filter(j => (j.name || '').toLowerCase().includes(value));
      matches.forEach(j => {
        const item = document.createElement("div");
        item.textContent = j.name;
        item.className = "suggestion-item";
        item.onclick = () => {
          searchInput.value = j.name;
          suggestionsBox.innerHTML = "";
          focusJunction(j.name);
        };
        suggestionsBox.appendChild(item);
      });
    });

    function focusJunction(name) {
      const target = junctions.find(j => j.name === name);
      if (target) {
        const key = target.name.toUpperCase();
        const marker = markers[key];
        if (marker) {
          map.setView(target.coords, 15);
          const data = liveData[key] || { junction: key, light: 'UNKNOWN', countdown: 0 };
          marker.setPopupContent(generatePopupHtml(data)).openPopup();
        }
      } else {
        alert("⚠️ Junction not found");
      }
    }
  })
  .catch(err => console.error("Failed to load junctions.json:", err));

/* --------------------------
   Socket traffic updates
   -------------------------- */
socket.on("traffic-update", (data) => {
  if (!data || !data.junction) return;
  const junction = String(data.junction).toUpperCase();
  liveData[junction] = data;

  const marker = markers[junction];
  if (marker && marker.isPopupOpen()) {
    marker.setPopupContent(generatePopupHtml(data));
  }
});

/* --------------------------
   Live user location
   -------------------------- */
let prevNearestName = null;
let prevNearestDistance = Infinity;
let lastSwitchTime = 0;
const SWITCH_COOLDOWN_MS = 2000;
const DISTANCE_HYSTERESIS_KM = 0.03;
const AUTO_OPEN_MAX_DISTANCE_KM = 1.5;

let userMarker = null;

if (navigator.geolocation) {
  navigator.geolocation.watchPosition(
    (pos) => {
      const lat = pos.coords.latitude;
      const lng = pos.coords.longitude;

      const userLocationIcon = L.divIcon({
        className: 'user-location-icon',
        html: '<div class="user-location-dot"></div>',
        iconSize: [30, 30],
        iconAnchor: [15, 15]
      });

      if (userMarker) {
        userMarker.setLatLng([lat, lng]);
      } else {
        userMarker = L.marker([lat, lng], { icon: userLocationIcon })
          .addTo(map)
          .bindPopup("📍 You are here");
      }

      if (!map._userLocationCentered) {
        map.setView([lat, lng], 15);
        userMarker.openPopup();
        map._userLocationCentered = true;
      }

      if (!junctionsList || junctionsList.length === 0) return;

      let nearest = null;
      let nearestDist = Infinity;
      junctionsList.forEach(j => {
        const d = getDistanceKm(lat, lng, j.coords[0], j.coords[1]);
        if (d < nearestDist) {
          nearestDist = d;
          nearest = j;
        }
      });

      if (!nearest) return;

      const now = Date.now();
      const nearestName = (nearest.name || '').toUpperCase();
      const isDifferent = prevNearestName !== nearestName;
      const becameCloser = (prevNearestDistance - nearestDist) > DISTANCE_HYSTERESIS_KM;
      const withinRadius = nearestDist <= AUTO_OPEN_MAX_DISTANCE_KM;
      const cooldownExpired = (now - lastSwitchTime) > SWITCH_COOLDOWN_MS;

      if (prevNearestName === null) {
        if (withinRadius) {
          autoOpenNearest(nearestName);
          prevNearestName = nearestName;
          prevNearestDistance = nearestDist;
          lastSwitchTime = now;
        }
      } else if (isDifferent && cooldownExpired && (becameCloser || withinRadius)) {
        autoOpenNearest(nearestName);
        prevNearestName = nearestName;
        prevNearestDistance = nearestDist;
        lastSwitchTime = now;
      } else {
        prevNearestDistance = Math.min(prevNearestDistance, nearestDist);
      }
    },
    (err) => console.warn("Geolocation error:", err.message),
    { enableHighAccuracy: true, maximumAge: 0, timeout: 10000 }
  );
}

function autoOpenNearest(junctionName) {
  const marker = markers[junctionName];
  if (!marker) return;
  const data = liveData[junctionName] || { junction: junctionName, light: 'UNKNOWN', countdown: 0 };
  marker.setPopupContent(generatePopupHtml(data)).openPopup();
}
