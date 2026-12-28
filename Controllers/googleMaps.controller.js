const https = require('https');
const { URL } = require('url');
const logger = require('../utils/logger');

const GOOGLE_MAPS_API_KEY = process.env.GOOGLE_MAPS_API_KEY || 'AIzaSyDQq0QpnwQKzDR99ObP1frWj_uRTQ54pbo';
const AUTocomplete_API_URL = 'https://maps.googleapis.com/maps/api/place/autocomplete/json';
const PLACE_DETAILS_API_URL = 'https://maps.googleapis.com/maps/api/place/details/json';
const TEXT_SEARCH_API_URL = 'https://maps.googleapis.com/maps/api/place/textsearch/json';
const GEOCODE_API_URL = 'https://maps.googleapis.com/maps/api/geocode/json';
const TRANSIT_TYPES = new Set([
  'subway_station',
  'transit_station',
  'train_station',
  'bus_station',
  'light_rail_station'
]);
const LANDMARK_QUERY = /\b(metro|station|airport|junction|bus|stand|terminal|railway)\b/i;
const DEFAULT_SEARCH_RADIUS_METERS = 50000;
const MAX_SEARCH_RADIUS_METERS = 50000;

/**
 * Helper function to make HTTPS GET requests
 */
const httpsGet = (url) => {
  return new Promise((resolve, reject) => {
    const urlObj = new URL(url);
    const options = {
      hostname: urlObj.hostname,
      path: urlObj.pathname + urlObj.search,
      method: 'GET',
      headers: {
        'Accept': 'application/json',
      },
    };

    const req = https.get(options, (res) => {
      let data = '';

      res.on('data', (chunk) => {
        data += chunk;
      });

      res.on('end', () => {
        try {
          const jsonData = JSON.parse(data);
          resolve(jsonData);
        } catch (error) {
          reject(new Error('Failed to parse JSON response'));
        }
      });
    });

    req.on('error', (error) => {
      reject(error);
    });

    req.setTimeout(10000, () => {
      req.destroy();
      reject(new Error('Request timeout'));
    });
  });
};

const parseSearchBias = (lat, lng, radius) => {
  if (lat == null || lng == null || lat === '' || lng === '') {
    return { error: null, bias: null };
  }

  const latitude = parseFloat(lat);
  const longitude = parseFloat(lng);
  if (isNaN(latitude) || isNaN(longitude) || (Math.abs(latitude) < 0.01 && Math.abs(longitude) < 0.01)) {
    return {
      error: 'Invalid latitude or longitude values',
      bias: null
    };
  }

  const parsedRadius = parseInt(radius, 10);
  const searchRadius = Math.min(
    Number.isFinite(parsedRadius) && parsedRadius > 0
      ? parsedRadius
      : DEFAULT_SEARCH_RADIUS_METERS,
    MAX_SEARCH_RADIUS_METERS
  );

  return {
    error: null,
    bias: { latitude, longitude, searchRadius }
  };
};

const stationLabel = (name, types, query) => {
  const base = String(name || '').trim();
  if (!base) return base;
  const typeList = types || [];
  const alreadyNamed = /\b(metro|station|airport|terminal)\b/i.test(base);
  if (alreadyNamed) return base;
  if (typeList.includes('subway_station') || /\bmetro\b/i.test(query)) {
    return `${base} Metro Station`;
  }
  if (typeList.some((type) => TRANSIT_TYPES.has(type))) {
    return `${base} Station`;
  }
  return base;
};

const toPrediction = (place, query = '') => {
  const rawName = place.structured_formatting?.main_text || place.name || place.description;
  const name = stationLabel(rawName, place.types || [], query);
  const secondary =
    place.structured_formatting?.secondary_text ||
    place.formatted_address ||
    place.description ||
    '';
  const description = place.description && place.description !== rawName
    ? place.description
    : [name, secondary].filter(Boolean).join(', ');

  return {
    place_id: place.place_id,
    description,
    structured_formatting: {
      main_text: name || description,
      secondary_text: secondary
    },
    types: place.types || [],
    location: place.geometry?.location || place.location
  };
};

const hasTransitType = (prediction) =>
  (prediction.types || []).some((type) => TRANSIT_TYPES.has(type));

const mergePredictions = (query, groups) => {
  const seen = new Set();
  const merged = [];

  groups.flat().forEach((item) => {
    if (!item?.place_id || seen.has(item.place_id)) return;
    seen.add(item.place_id);
    merged.push(toPrediction(item, query));
  });

  if (!LANDMARK_QUERY.test(query)) {
    return merged;
  }

  return merged.sort((a, b) => Number(hasTransitType(b)) - Number(hasTransitType(a)));
};

const fetchAutocompletePredictions = async (query, bias) => {
  let url = `${AUTocomplete_API_URL}?input=${encodeURIComponent(query)}&key=${GOOGLE_MAPS_API_KEY}&components=country:in&language=en&region=in`;
  if (bias) {
    url += `&location=${bias.latitude},${bias.longitude}&radius=${bias.searchRadius}`;
  }

  const data = await httpsGet(url);
  if (data.status !== 'OK' && data.status !== 'ZERO_RESULTS') {
    const error = new Error(data.error_message || `Google Places API error: ${data.status}`);
    error.status = data.status;
    throw error;
  }
  return data.predictions || [];
};

const fetchTextSearchPredictions = async (query, bias) => {
  let url = `${TEXT_SEARCH_API_URL}?query=${encodeURIComponent(query)}&key=${GOOGLE_MAPS_API_KEY}&language=en&region=in`;
  if (bias) {
    url += `&location=${bias.latitude},${bias.longitude}&radius=${bias.searchRadius}`;
  }

  const data = await httpsGet(url);
  if (data.status !== 'OK' && data.status !== 'ZERO_RESULTS') {
    logger.warn(`Google Text Search API error: ${data.status} - ${data.error_message || 'Unknown error'}`);
    return [];
  }
  return data.results || [];
};

const fetchGeocodePredictions = async (query) => {
  const url = `${GEOCODE_API_URL}?address=${encodeURIComponent(query)}&components=country:IN&key=${GOOGLE_MAPS_API_KEY}&language=en&region=in`;
  const data = await httpsGet(url);
  if (data.status !== 'OK' && data.status !== 'ZERO_RESULTS') {
    logger.warn(`Google Geocoding API error: ${data.status} - ${data.error_message || 'Unknown error'}`);
    return [];
  }

  return (data.results || []).slice(0, 5).map((result) => ({
    place_id: result.place_id,
    description: result.formatted_address,
    name: result.address_components?.[0]?.long_name || result.formatted_address,
    formatted_address: result.formatted_address,
    geometry: result.geometry,
    types: result.types || []
  }));
};

/**
 * Get place predictions (autocomplete)
 * GET /api/google-maps/places/autocomplete?query=...&lat=...&lng=...&radius=...
 */
const getPlacePredictions = async (req, res) => {
  try {
    const { query, lat, lng, radius = DEFAULT_SEARCH_RADIUS_METERS } = req.query;

    if (!query || query.trim().length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Query parameter is required',
        error: 'VALIDATION_ERROR'
      });
    }

    const parsedBias = parseSearchBias(lat, lng, radius);
    if (parsedBias.error && lat && lng) {
      return res.status(400).json({
        success: false,
        message: parsedBias.error,
        error: 'VALIDATION_ERROR'
      });
    }

    const trimmedQuery = String(query).trim();
    logger.info(`Fetching place predictions for query: ${trimmedQuery}`);

    let autocomplete = [];
    try {
      autocomplete = await fetchAutocompletePredictions(trimmedQuery, parsedBias.bias);
    } catch (autocompleteError) {
      logger.error(`Google Places API error: ${autocompleteError.status || ''} - ${autocompleteError.message}`);
    }

    const textResults = await fetchTextSearchPredictions(trimmedQuery, parsedBias.bias);
    let predictions = mergePredictions(trimmedQuery, [autocomplete, textResults]);

    if (predictions.length === 0) {
      const geocodeResults = await fetchGeocodePredictions(trimmedQuery);
      predictions = mergePredictions(trimmedQuery, [geocodeResults]);
    }

    logger.info(`Found ${predictions.length} place predictions for query: ${trimmedQuery}`);

    res.status(200).json({
      success: true,
      data: {
        predictions
      }
    });
  } catch (error) {
    logger.error('Error fetching place predictions:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch place predictions',
      error: error.message || 'INTERNAL_SERVER_ERROR',
      data: {
        predictions: []
      }
    });
  }
};

/**
 * Get place details by place_id
 * GET /api/google-maps/places/details?place_id=...
 */
const getPlaceDetails = async (req, res) => {
  try {
    const { place_id } = req.query;

    // Validate required parameters
    if (!place_id || place_id.trim().length === 0) {
      return res.status(400).json({
        success: false,
        message: 'place_id parameter is required',
        error: 'VALIDATION_ERROR'
      });
    }

    // Build Google Places Details API URL
    const url = `${PLACE_DETAILS_API_URL}?place_id=${encodeURIComponent(place_id)}&key=${GOOGLE_MAPS_API_KEY}&fields=place_id,formatted_address,name,geometry`;

    logger.info(`Fetching place details for place_id: ${place_id}`);

    // Call Google Places API
    const data = await httpsGet(url);

    // Handle Google API errors
    if (data.status !== 'OK') {
      logger.error(`Google Places Details API error: ${data.status} - ${data.error_message || 'Unknown error'}`);
      return res.status(500).json({
        success: false,
        message: `Google Places Details API error: ${data.status}`,
        error: data.error_message || 'GOOGLE_API_ERROR',
        data: null
      });
    }

    // Return place details
    const placeDetails = data.result || null;
    
    logger.info(`Successfully fetched place details for place_id: ${place_id}`);

    res.status(200).json({
      success: true,
      data: placeDetails
    });

  } catch (error) {
    logger.error('Error fetching place details:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch place details',
      error: error.message || 'INTERNAL_SERVER_ERROR',
      data: null
    });
  }
};

/**
 * Geocode an address or landmark when autocomplete returns no results
 * GET /api/google-maps/geocode?address=...
 */
const geocodeAddress = async (req, res) => {
  try {
    const { address } = req.query;

    if (!address || String(address).trim().length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Address parameter is required',
        error: 'VALIDATION_ERROR'
      });
    }

    const url = `${GEOCODE_API_URL}?address=${encodeURIComponent(String(address).trim())}&components=country:IN&key=${GOOGLE_MAPS_API_KEY}`;
    logger.info(`Geocoding address query: ${address}`);

    const data = await httpsGet(url);

    if (data.status !== 'OK' && data.status !== 'ZERO_RESULTS') {
      logger.error(`Google Geocoding API error: ${data.status} - ${data.error_message || 'Unknown error'}`);
      return res.status(500).json({
        success: false,
        message: `Google Geocoding API error: ${data.status}`,
        error: data.error_message || 'GOOGLE_API_ERROR',
        data: { results: [] }
      });
    }

    const results = (data.results || []).slice(0, 5).map((result) => ({
      place_id: result.place_id,
      formatted_address: result.formatted_address,
      name: result.address_components?.[0]?.long_name || result.formatted_address,
      geometry: result.geometry,
      types: result.types || []
    }));

    res.status(200).json({
      success: true,
      data: { results }
    });
  } catch (error) {
    logger.error('Error geocoding address:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to geocode address',
      error: error.message || 'INTERNAL_SERVER_ERROR',
      data: { results: [] }
    });
  }
};

module.exports = {
  getPlacePredictions,
  getPlaceDetails,
  geocodeAddress
};

