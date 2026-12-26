from flask import Blueprint, Response, request, jsonify
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import math
import re
import secrets
import time
import requests
from utils.maps_api import GoogleMapsAPI
from utils.route_generator import RouteGenerator
from utils.route_optimizer import RouteOptimizer
from utils.railway_stations import (
    get_state_summary,
    get_station_by_code,
    search_stations,
    total_station_count,
    find_nearest_station,
)
from models.route_history import RouteHistory
from models.saved_routes import SavedRoutes
from config.config import Config

route_bp = Blueprint('routes', __name__, url_prefix='/api/routes')

_api_cache = {}
CACHE_TTL_SECONDS = 600

maps_api = GoogleMapsAPI()
route_generator = RouteGenerator()
optimizer = RouteOptimizer()

@route_bp.route('/search', methods=['POST'])
def search_routes():
    """
    Search for routes between origin and destination
    Returns multiple route options with traffic and optimization
    """
    try:
        data = request.get_json()
        
        origin = data.get('origin')
        destination = data.get('destination')
        travel_mode = data.get('travel_mode', 'driving')
        user_id = data.get('user_id')
        
        if not all([origin, destination]):
            return jsonify({'error': 'Origin and destination are required'}), 400
        
        # Geocode addresses (Google first, OSM fallback)
        origin_coords = maps_api.geocode_address(origin)
        dest_coords = maps_api.geocode_address(destination)
        data_source = 'google'

        if not origin_coords:
            origin_coords = route_generator.geocode_address(origin)
        if not dest_coords:
            dest_coords = route_generator.geocode_address(destination)

        if not origin_coords or not dest_coords:
            return jsonify({'error': 'Could not geocode addresses'}), 400

        routes = None
        # Coordinate-based routing is more accurate than address strings
        origin_str = f"{origin_coords['lat']},{origin_coords['lng']}"
        dest_str = f"{dest_coords['lat']},{dest_coords['lng']}"

        if Config.GOOGLE_MAPS_API_KEY:
            routes = maps_api.get_routes(origin_str, dest_str, travel_mode, alternatives=True)

        if not routes:
            data_source = 'osrm'
            routes = route_generator.get_routes(origin_coords, dest_coords, travel_mode)

        if not routes:
            return jsonify({'error': 'No routes found'}), 404
        
        # Format routes
        formatted_routes = []
        for idx, route in enumerate(routes):
            formatted = maps_api.format_route_response(route, idx)
            if formatted:
                formatted_routes.append(formatted)
        
        analysis = optimizer.analyze_routes(routes)
        recommendations = optimizer.get_recommendations(routes, analysis)
        recommendations = optimizer.enrich_recommendations(recommendations, formatted_routes)
        
        # Apply Dijkstra for shortest path
        dijkstra_result = optimizer.apply_dijkstra(routes)
        
        # Apply A* for fastest path
        astar_result = optimizer.apply_astar(routes)
        
        response = {
            'origin': {
                'address': origin,
                'resolved': origin_coords.get('formatted_address', origin),
                'coordinates': origin_coords,
            },
            'destination': {
                'address': destination,
                'resolved': dest_coords.get('formatted_address', destination),
                'coordinates': dest_coords,
            },
            'travel_mode': travel_mode,
            'routes': formatted_routes,
            'analysis': analysis,
            'recommendations': recommendations,
            'algorithms': {
                'dijkstra': dijkstra_result,
                'astar': astar_result
            },
            'total_routes': len(formatted_routes),
            'data_source': data_source,
        }

        if user_id and formatted_routes:
            best_idx = (
                recommendations.get('best', {}) or {}
            ).get('route_index')
            if best_idx is None:
                fastest = recommendations.get('fastest')
                best_idx = fastest['route_index'] if fastest else 0
            best_route = formatted_routes[best_idx]
            RouteHistory.create({
                'user_id': user_id,
                'source': origin,
                'destination': destination,
                'source_coords': origin_coords,
                'destination_coords': dest_coords,
                'route_name': best_route['route_name'],
                'distance': best_route['distance']['value'],
                'duration': best_route['duration']['value'],
                'traffic_status': best_route['traffic']['status'],
                'delay_time': best_route['traffic']['delay'],
                'travel_mode': travel_mode,
                'route_type': 'best'
            })

            saved = SavedRoutes.save_or_update({
                'user_id': user_id,
                'route_name': best_route['route_name'],
                'route_index': best_idx,
                'source': origin,
                'destination': destination,
                'source_coords': origin_coords,
                'destination_coords': dest_coords,
                'distance': best_route['distance']['value'],
                'duration': best_route['duration']['value'],
                'travel_mode': travel_mode,
                'traffic_status': best_route['traffic']['status'],
                'delay_time': best_route['traffic'].get('delay', 0),
                'via_summary': best_route.get('via_summary', best_route.get('summary', '')),
                'auto_saved': True,
            })
            response['auto_saved'] = True
            response['saved_route_id'] = str(saved['_id'])

        return jsonify(response), 200
        
    except Exception as e:
        print(f"Route search error: {str(e)}")
        return jsonify({'error': str(e)}), 500

@route_bp.route('/compare', methods=['POST'])
def compare_routes():
    """Compare specific routes in detail"""
    try:
        data = request.get_json()
        route_indices = data.get('route_indices', [])
        routes_data = data.get('routes', [])
        
        if not routes_data:
            return jsonify({'error': 'No routes provided'}), 400
        
        comparison = []
        
        for idx in route_indices:
            if idx < len(routes_data):
                route = routes_data[idx]
                comparison.append({
                    'route_index': idx,
                    'route_name': route.get('route_name'),
                    'distance': route.get('distance'),
                    'duration': route.get('duration'),
                    'traffic': route.get('traffic'),
                    'summary': route.get('summary')
                })
        
        return jsonify({
            'comparison': comparison,
            'total_compared': len(comparison)
        }), 200
        
    except Exception as e:
        return jsonify({'error': str(e)}), 500

def _clamp_tomtom_bbox(bbox_str, max_area_km2=8500.0):
    """Scale down bboxes exceeding TomTom's 10,000 km2 limit around their center."""
    try:
        min_lon, min_lat, max_lon, max_lat = [float(x.strip()) for x in bbox_str.split(',')]
    except (ValueError, AttributeError):
        return bbox_str

    mid_lat = (min_lat + max_lat) / 2.0
    km_per_deg_lat = 110.574
    km_per_deg_lon = max(1.0, 111.320 * math.cos(math.radians(mid_lat)))
    width_km = abs(max_lon - min_lon) * km_per_deg_lon
    height_km = abs(max_lat - min_lat) * km_per_deg_lat
    area_km2 = width_km * height_km

    if area_km2 <= max_area_km2 or area_km2 <= 0:
        return bbox_str

    scale = math.sqrt(max_area_km2 / area_km2)
    half_lon = ((max_lon - min_lon) * scale) / 2.0
    half_lat = ((max_lat - min_lat) * scale) / 2.0
    mid_lon = (min_lon + max_lon) / 2.0
    return f"{mid_lon - half_lon:.5f},{mid_lat - half_lat:.5f},{mid_lon + half_lon:.5f},{mid_lat + half_lat:.5f}"


@route_bp.route('/traffic/incidents', methods=['GET'])
def get_live_traffic_incidents():
    """Proxy TomTom incidentDetails so the browser avoids CORS/timeouts."""
    bbox = request.args.get('bbox', '').strip()
    if not bbox:
        return jsonify({'error': 'bbox query required (minLon,minLat,maxLon,maxLat)'}), 400

    bbox = _clamp_tomtom_bbox(bbox)

    key = Config.TOMTOM_TRAFFIC_API_KEY
    if not key:
        return jsonify({'error': 'TOMTOM_TRAFFIC_API_KEY not set on server (.env)'}), 503

    url = 'https://api.tomtom.com/traffic/services/5/incidentDetails'
    fields = '{incidents{type,geometry{type,coordinates},properties{iconCategory,magnitudeOfDelay,events{description,code},roadNumbers,length,from,to,delay}}}'
    try:
        response = requests.get(
            url,
            params={'bbox': bbox, 'fields': fields, 'language': 'en-GB', 'key': key},
            timeout=12,
        )
        data = response.json()
        if not response.ok:
            msg = (
                data.get('detailedError', {}).get('message')
                or data.get('error')
                or f'HTTP {response.status_code}'
            )
            return jsonify({'error': msg}), response.status_code
        return jsonify({'incidents': data.get('incidents', [])}), 200
    except requests.Timeout:
        return jsonify({'error': 'Traffic service timed out'}), 504
    except requests.RequestException as e:
        return jsonify({'error': str(e)}), 502


def _classify_osm_poi(tags):
    if not tags:
        return None
    tourism = tags.get('tourism', '')
    amenity = tags.get('amenity', '')
    shop = tags.get('shop', '')

    if tourism in ('hotel', 'motel', 'guest_house'):
        return 'hotel', tourism
    if amenity in ('hospital', 'clinic'):
        return 'hospital', amenity
    if amenity in ('school', 'college', 'university', 'kindergarten'):
        return 'school', amenity
    if shop or amenity in ('marketplace', 'mall', 'supermarket', 'convenience'):
        return 'shop', shop or amenity
    if amenity in ('restaurant', 'cafe', 'fast_food', 'pharmacy'):
        return 'shop', amenity
    return None, None


def _parse_overpass_places(elements):
    places = []
    seen = set()
    for el in elements or []:
        tags = el.get('tags') or {}
        poi_type, detail = _classify_osm_poi(tags)
        if not poi_type:
            continue

        lat = el.get('lat')
        lon = el.get('lon')
        if lat is None or lon is None:
            center = el.get('center') or {}
            lat = center.get('lat')
            lon = center.get('lon')
        if lat is None or lon is None:
            continue

        el_id = el.get('id')
        key = (el_id, round(lat, 5), round(lon, 5))
        if key in seen:
            continue
        seen.add(key)

        name = tags.get('name') or tags.get('brand') or tags.get('operator') or 'Unnamed place'
        places.append({
            'id': el_id,
            'lat': lat,
            'lon': lon,
            'name': name,
            'type': poi_type,
            'detail': detail,
        })
    return places


@route_bp.route('/places/nearby', methods=['GET'])
def get_nearby_places():
    """POIs (hotels, schools, shops) via OpenStreetMap Overpass for the traffic map."""
    bbox = request.args.get('bbox', '').strip()
    if not bbox:
        return jsonify({'error': 'bbox query required (south,west,north,east)'}), 400

    try:
        parts = [float(x.strip()) for x in bbox.split(',')]
        if len(parts) != 4:
            raise ValueError('bbox must have 4 numbers')
        south, west, north, east = parts
    except (TypeError, ValueError):
        return jsonify({'error': 'Invalid bbox (south,west,north,east)'}), 400

    if north <= south or east <= west:
        return jsonify({'error': 'Invalid bbox bounds'}), 400

    if (north - south) > 0.15 or (east - west) > 0.15:
        return jsonify({'error': 'Area too large — zoom in to see places'}), 400

    query = f"""[out:json][timeout:28];
(
  node["tourism"~"hotel|motel|guest_house"]({south},{west},{north},{east});
  way["tourism"~"hotel|motel|guest_house"]({south},{west},{north},{east});
  node["amenity"~"school|college|university|kindergarten"]({south},{west},{north},{east});
  way["amenity"~"school|college|university|kindergarten"]({south},{west},{north},{east});
  node["shop"]({south},{west},{north},{east});
  way["shop"]({south},{west},{north},{east});
  node["amenity"~"restaurant|cafe|fast_food|marketplace|mall|supermarket|convenience|hospital|pharmacy"]({south},{west},{north},{east});
);
out center 200;"""

    try:
        response = requests.post(
            'https://overpass-api.de/api/interpreter',
            data={'data': query},
            timeout=30,
        )
        data = response.json()
        if not response.ok:
            return jsonify({'error': data.get('remark', 'Overpass request failed')}), 502
    except requests.Timeout:
        return jsonify({'error': 'Places service timed out'}), 504
    except requests.RequestException as e:
        return jsonify({'error': str(e)}), 502

    places = _parse_overpass_places(data.get('elements', []))
    return jsonify({'places': places}), 200


@route_bp.route('/traffic/<route_id>', methods=['GET'])
def get_traffic_info(route_id):
    """Get detailed traffic information for a route"""
    try:
        # This would fetch real-time traffic data
        # For now, return mock data structure
        
        traffic_data = {
            'route_id': route_id,
            'current_traffic': 'Medium',
            'delay_minutes': 8,
            'congestion_points': [
                {
                    'location': 'Main Street & 5th Ave',
                    'severity': 'High',
                    'delay': '5 min'
                },
                {
                    'location': 'Highway 101 Exit 23',
                    'severity': 'Medium',
                    'delay': '3 min'
                }
            ],
            'updated_at': 'Just now'
        }
        
        return jsonify(traffic_data), 200
        
    except Exception as e:
        return jsonify({'error': str(e)}), 500

@route_bp.route('/optimize', methods=['POST'])
def optimize_route():
    """
    Optimize a specific route using algorithms
    """
    try:
        data = request.get_json()
        routes = data.get('routes', [])
        optimization_type = data.get('type', 'both')  # shortest, fastest, both
        
        if not routes:
            return jsonify({'error': 'No routes provided'}), 400
        
        result = {}
        
        if optimization_type in ['shortest', 'both']:
            dijkstra_result = optimizer.apply_dijkstra(routes)
            result['shortest'] = dijkstra_result
        
        if optimization_type in ['fastest', 'both']:
            astar_result = optimizer.apply_astar(routes)
            result['fastest'] = astar_result
        
        return jsonify(result), 200
        
    except Exception as e:
        return jsonify({'error': str(e)}), 500


def _cache_get(key):
    entry = _api_cache.get(key)
    if entry and time.time() - entry['ts'] < CACHE_TTL_SECONDS:
        return entry['data']
    return None


def _cache_set(key, data):
    _api_cache[key] = {'ts': time.time(), 'data': data}


def _format_aviation_time(value):
    if not value:
        return '—'
    text = str(value)
    if 'T' in text:
        return text.split('T')[1][:5]
    if re.match(r'^\d{2}:\d{2}', text):
        return text[:5]
    return text[:16]


def _parse_aviationstack_flight(item, context_iata):
    dep = item.get('departure') or {}
    arr = item.get('arrival') or {}
    airline = (item.get('airline') or {}).get('name') or 'Unknown'
    flight = item.get('flight') or {}
    flight_no = flight.get('iata') or str(flight.get('number') or '—')
    dep_iata = dep.get('iata') or '—'
    arr_iata = arr.get('iata') or '—'

    if dep_iata == context_iata:
        leg_type = 'Departure'
        delay = dep.get('delay') or 0
    elif arr_iata == context_iata:
        leg_type = 'Arrival'
        delay = arr.get('delay') or 0
    else:
        leg_type = 'Transit'
        delay = dep.get('delay') or arr.get('delay') or 0

    status = item.get('flight_status') or 'scheduled'
    if delay and int(delay) > 0:
        status_text = f'Delayed {delay}m'
    elif status == 'active':
        status_text = 'En route'
    elif status == 'landed':
        status_text = 'Landed'
    elif status == 'cancelled':
        status_text = 'Cancelled'
    else:
        status_text = 'On Time'

    return {
        'flightNo': flight_no,
        'airline': airline,
        'type': leg_type,
        'source': dep_iata,
        'destination': arr_iata,
        'dep': _format_aviation_time(dep.get('estimated') or dep.get('scheduled')),
        'arr': _format_aviation_time(arr.get('estimated') or arr.get('scheduled')),
        'duration': '—',
        'status': status_text,
    }


def _fetch_aviationstack_flights(iata, flight_type):
    key = Config.AVIATIONSTACK_API_KEY
    if not key:
        return None, 'AVIATIONSTACK_API_KEY not set on server (.env)'

    base_url = 'http://api.aviationstack.com/v1/flights'
    flights = []
    seen = set()

    def pull(param_name):
        try:
            response = requests.get(
                base_url,
                params={'access_key': key, param_name: iata, 'limit': 25},
                timeout=15,
            )
            data = response.json()
            if not response.ok:
                msg = data.get('error', {}).get('message') or data.get('error') or f'HTTP {response.status_code}'
                return msg
            for item in data.get('data') or []:
                parsed = _parse_aviationstack_flight(item, iata)
                dedupe_key = f"{parsed['flightNo']}|{parsed['dep']}|{parsed['type']}"
                if dedupe_key in seen:
                    continue
                seen.add(dedupe_key)
                flights.append(parsed)
            return None
        except requests.Timeout:
            return 'Aviation service timed out'
        except requests.RequestException as exc:
            return str(exc)

    errors = []
    if flight_type in ('departure', 'both'):
        err = pull('dep_iata')
        if err:
            errors.append(err)
    if flight_type in ('arrival', 'both'):
        err = pull('arr_iata')
        if err:
            errors.append(err)

    flights.sort(key=lambda f: f.get('dep') or '')
    if flights:
        return {'flights': flights, 'live': True, 'source': 'aviationstack'}, None
    if errors:
        return None, errors[0]
    return {'flights': [], 'live': True, 'source': 'aviationstack'}, None


def _railway_time_only(value):
    if not value:
        return '—'
    text = str(value).strip()
    if re.match(r'^\d{2}:\d{2}', text):
        return text[:5]
    match = re.search(r'(\d{2}:\d{2})', text)
    return match.group(1) if match else text[:12]


def _parse_indian_rail_train(item):
    delay_arr = str(item.get('DelayInArrival') or '').strip()
    delay_dep = str(item.get('DelayInDeparture') or '').strip()
    if delay_arr in ('RT', '00:00', '') and delay_dep in ('RT', '00:00', ''):
        status = 'On Time'
    elif delay_arr not in ('RT', '00:00', ''):
        status = f'Delayed {delay_arr}'
    elif delay_dep not in ('RT', '00:00', ''):
        status = f'Delayed {delay_dep}'
    else:
        status = 'On Time'

    platform = str(
        item.get('PlatformNumber')
        or item.get('ExpectedPlatformNo')
        or item.get('Platform')
        or '—'
    ).strip() or '—'

    return {
        'trainNo': str(item.get('Number') or '—'),
        'name': str(item.get('Name') or '—'),
        'type': 'At station',
        'source': str(item.get('Source') or '—'),
        'destination': str(item.get('Destination') or '—'),
        'dep': _railway_time_only(item.get('ExpectedDeparture') or item.get('ScheduleDeparture')),
        'arr': _railway_time_only(item.get('ExpectedArrival') or item.get('ScheduleArrival')),
        'platform': platform,
        'duration': str(item.get('Halt') or '—'),
        'status': status,
    }


IRCTC_CONNECT_BASE = 'https://api.irctc.rajivdubey.tech'
IRCTC_SDK_SIGNING_SECRET = (
    '97c56e08b27b161124f88acd4f24d1bd50f48075f11dc23b9ea6c0bc9b2f8794'
)


def _irctc_connect_headers(method, path, api_key):
    timestamp = str(int(time.time() * 1000))
    nonce = secrets.token_hex(32)
    payload_hash = hashlib.sha256(b'').hexdigest()
    canonical = '\n'.join([method.upper(), path, timestamp, nonce, payload_hash, api_key])
    signature = hmac.new(
        IRCTC_SDK_SIGNING_SECRET.encode(),
        canonical.encode(),
        hashlib.sha256,
    ).hexdigest()
    return {
        'x-api-key': api_key,
        'Accept': 'application/json',
        'x-irctc-sdk-ts': timestamp,
        'x-irctc-sdk-nonce': nonce,
        'x-irctc-sdk-payload-sha256': payload_hash,
        'x-irctc-sdk-signature': signature,
        'x-irctc-sdk-version': '1',
    }


def _parse_ntes_delay(value):
    text = str(value or '').strip()
    if not text or text.lower() in ('on time', 'rt', '00:00'):
        return 'On Time'
    if 'delay' in text.lower():
        return text
    return f'Delayed {text}'


def _parse_ntes_train(item):
    delay_arr = item.get('DelayArr')
    delay_dep = item.get('DelayDep')
    if delay_arr and str(delay_arr).strip().lower() not in ('on time', 'rt', ''):
        status = _parse_ntes_delay(delay_arr)
    elif delay_dep and str(delay_dep).strip().lower() not in ('on time', 'rt', ''):
        status = _parse_ntes_delay(delay_dep)
    else:
        status = 'On Time'

    platform = str(item.get('Platform') or item.get('ExpectedPlatform') or '—').strip() or '—'
    return {
        'trainNo': str(item.get('TrainNumber') or '—'),
        'name': str(item.get('TrainName') or '—'),
        'type': 'At station',
        'source': str(item.get('Source') or item.get('From') or '—'),
        'destination': str(item.get('Destination') or item.get('To') or '—'),
        'dep': _railway_time_only(item.get('ETD') or item.get('STD')),
        'arr': _railway_time_only(item.get('ETA') or item.get('STA')),
        'platform': platform,
        'duration': str(item.get('Halt') or '—'),
        'status': status,
    }


def _parse_irctc_connect_train(item):
    platform = str(
        item.get('platform')
        or item.get('Platform')
        or item.get('pfNo')
        or '—'
    ).strip() or '—'
    delay = str(item.get('delay') or item.get('Delay') or '').strip()
    status = 'On Time'
    if delay and delay.lower() not in ('', 'on time', '0', '00:00', 'rt'):
        status = f'Delayed {delay}' if 'delay' not in delay.lower() else delay

    return {
        'trainNo': str(item.get('trainno') or item.get('trainNo') or '—'),
        'name': str(item.get('trainname') or item.get('trainName') or '—'),
        'type': 'At station',
        'source': str(item.get('source') or '—'),
        'destination': str(item.get('dest') or item.get('destination') or '—'),
        'dep': _railway_time_only(item.get('timeat') or item.get('departure')),
        'arr': _railway_time_only(item.get('timeat') or item.get('arrival')),
        'platform': platform,
        'duration': str(item.get('halt') or item.get('Halt') or '—'),
        'status': status,
    }


def _platform_sort_key(value):
    text = str(value).strip().upper()
    if text.isdigit():
        return (0, int(text))
    return (1, text)


def _live_platforms_from_trains(trains):
    platforms = []
    seen = set()
    for train in trains or []:
        platform = str(train.get('platform') or '').strip()
        if not platform or platform in ('—', '-', 'NA', 'N/A'):
            continue
        key = platform.upper()
        if key in seen:
            continue
        seen.add(key)
        platforms.append(platform)
    return sorted(platforms, key=_platform_sort_key)


def _fetch_indian_rail_station(code, hours):
    key = Config.INDIAN_RAIL_API_KEY
    if not key:
        return None, None

    code = (code or '').strip().upper()
    api_code = 'CSMT' if code == 'CSTM' else code
    url = (
        f'http://indianrailapi.com/api/v2/LiveStation/apikey/{key}'
        f'/StationCode/{api_code}/hours/{hours}/'
    )
    try:
        response = requests.get(url, timeout=15)
        data = response.json()
        if not response.ok:
            return None, data.get('Message') or f'HTTP {response.status_code}'
        if str(data.get('ResponseCode')) != '200' or str(data.get('Status', '')).upper() != 'SUCCESS':
            return None, data.get('Message') or 'Indian Rail API returned an error'

        trains = [_parse_indian_rail_train(item) for item in (data.get('Trains') or [])]
        return {
            'trains': trains,
            'live': True,
            'source': 'indianrailapi',
            'stationCode': code,
            'hours': int(hours),
            'livePlatforms': _live_platforms_from_trains(trains),
        }, None
    except requests.Timeout:
        return None, 'Indian Rail API timed out'
    except requests.RequestException as exc:
        return None, str(exc)


def _fetch_irctc_connect_station(code):
    key = Config.IRCTC_CONNECT_API_KEY
    if not key:
        return None, None

    code = (code or '').strip().upper()
    api_code = 'CSMT' if code == 'CSTM' else code
    path = f'/api/liveAtStation/{api_code}'
    headers = _irctc_connect_headers('GET', path, key)
    try:
        response = requests.get(f'{IRCTC_CONNECT_BASE}{path}', headers=headers, timeout=15)
        data = response.json()
        if not response.ok:
            return None, data.get('error') or data.get('message') or f'HTTP {response.status_code}'
        if not data.get('success'):
            return None, data.get('error') or 'IRCTC Connect returned an error'

        trains = [_parse_irctc_connect_train(item) for item in (data.get('data') or [])]
        return {
            'trains': trains,
            'live': True,
            'source': 'irctc-connect',
            'stationCode': code,
            'hours': 2,
            'livePlatforms': _live_platforms_from_trains(trains),
        }, None
    except requests.Timeout:
        return None, 'IRCTC Connect timed out'
    except requests.RequestException as exc:
        return None, str(exc)


def _fetch_ntes_station(code, hours):
    code = (code or '').strip().upper()
    api_code = 'CSMT' if code == 'CSTM' else code
    try:
        from ntes import NTESClient
    except ImportError:
        return None, None

    try:
        client = NTESClient()
        data = client.station_live(api_code, hours=int(hours))
        items = data.get('TrainsAtStation') or data.get('trains') or []
        trains = [_parse_ntes_train(item) for item in items]
        return {
            'trains': trains,
            'live': True,
            'source': 'ntes',
            'stationCode': code,
            'hours': int(hours),
            'livePlatforms': _live_platforms_from_trains(trains),
        }, None
    except Exception as exc:
        return None, str(exc)


def _fetch_railway_station_trains(code, hours):
    """Try Indian Rail API, then IRCTC Connect, then free NTES fallback."""
    providers = [
        lambda: _fetch_indian_rail_station(code, hours),
        lambda: _fetch_irctc_connect_station(code),
        lambda: _fetch_ntes_station(code, hours),
    ]
    errors = []
    for provider in providers:
        payload, error = provider()
        if payload is not None:
            return payload, None
        if error:
            errors.append(error)

    if not Config.INDIAN_RAIL_API_KEY and not Config.IRCTC_CONNECT_API_KEY:
        hint = (
            'No railway API key set. Get a free key at https://irctc.rajivdubey.tech '
            '→ IRCTC_CONNECT_API_KEY in backend/.env, or install ntes-client.'
        )
        return None, hint
    return None, errors[0] if errors else 'Railway data unavailable'


WIKIMEDIA_COMMONS_API = 'https://commons.wikimedia.org/w/api.php'
WIKIMEDIA_USER_AGENT = 'NaviPulse/1.0 (smart-route-finder; airport-photos)'


def _wikimedia_image_entries(pages):
    """Extract image URLs from Wikimedia API page results."""
    entries = []
    seen = set()
    for page in (pages or {}).values():
        title = page.get('title') or ''
        if not title.startswith('File:'):
            continue
        info = (page.get('imageinfo') or [{}])[0]
        mime = (info.get('mime') or '').lower()
        if mime and not mime.startswith('image/'):
            continue
        url = info.get('thumburl') or info.get('url')
        if not url or url in seen:
            continue
        seen.add(url)
        entries.append({
            'url': url,
            'title': title.replace('File:', ''),
            'source': 'wikimedia',
        })
    return entries


def _fetch_wikimedia_photos(queries, limit=12):
    """Search Wikimedia Commons for image files (free, no API key)."""
    photos = []
    seen = set()
    headers = {'User-Agent': WIKIMEDIA_USER_AGENT}

    for query in queries:
        if len(photos) >= limit:
            break
        if not query:
            continue
        try:
            response = requests.get(
                WIKIMEDIA_COMMONS_API,
                params={
                    'action': 'query',
                    'generator': 'search',
                    'gsrsearch': query,
                    'gsrnamespace': 6,
                    'gsrlimit': min(limit, 10),
                    'prop': 'imageinfo',
                    'iiprop': 'url|thumburl|mime',
                    'iiurlwidth': 1200,
                    'format': 'json',
                },
                headers=headers,
                timeout=15,
            )
            data = response.json()
            if not response.ok:
                continue
            pages = (data.get('query') or {}).get('pages') or {}
            for entry in _wikimedia_image_entries(pages):
                if entry['url'] in seen:
                    continue
                seen.add(entry['url'])
                photos.append(entry)
                if len(photos) >= limit:
                    break
        except requests.RequestException:
            continue

    return photos


def _fetch_wikimedia_airport_photos(name, city, iata, limit=12):
    """Search Wikimedia Commons for airport photos (free, no API key)."""
    queries = []
    if name:
        queries.append(f'{name} India airport')
    if city:
        queries.append(f'{city} airport India')
    if iata:
        queries.append(f'{iata} airport India')
    return _fetch_wikimedia_photos(queries, limit)


def _fetch_wikimedia_railway_photos(name, city, code, limit=12):
    """Search Wikimedia Commons for railway station photos."""
    queries = []
    if name:
        queries.append(f'{name} railway station India')
    if city:
        queries.append(f'{city} railway station India')
    if code:
        queries.append(f'{code} railway station India')
    queries.append('Indian Railways station India')
    return _fetch_wikimedia_photos(queries, limit)


@route_bp.route('/airport/photos', methods=['GET'])
def get_airport_photos():
    """Airport photo gallery via Wikimedia Commons (free API for all India airports)."""
    iata = request.args.get('iata', '').strip().upper()
    name = request.args.get('name', '').strip()
    city = request.args.get('city', '').strip()
    if not iata or len(iata) != 3:
        return jsonify({'error': 'iata query required (3-letter code, e.g. BLR)'}), 400

    cache_key = f'airport-photos:{iata}:{name}:{city}'
    cached = _cache_get(cache_key)
    if cached is not None:
        return jsonify(cached), 200

    photos = _fetch_wikimedia_airport_photos(name, city, iata)
    payload = {
        'iata': iata,
        'name': name,
        'city': city,
        'photos': photos,
        'count': len(photos),
        'live': bool(photos),
        'source': 'wikimedia-commons',
        'apiUrl': WIKIMEDIA_COMMONS_API,
        'categoryUrl': 'https://commons.wikimedia.org/wiki/Category:Airports_in_India',
        'docsUrl': 'https://commons.wikimedia.org/wiki/Commons:API/MediaWiki',
    }
    _cache_set(cache_key, payload)
    return jsonify(payload), 200


@route_bp.route('/airport/flights', methods=['GET'])
def get_airport_flights():
    """Proxy Aviationstack live departures/arrivals for an airport IATA code."""
    iata = request.args.get('iata', '').strip().upper()
    flight_type = request.args.get('type', 'both').lower()
    if not iata or len(iata) != 3:
        return jsonify({'error': 'iata query required (3-letter code, e.g. BLR)'}), 400
    if flight_type not in ('departure', 'arrival', 'both'):
        return jsonify({'error': 'type must be departure, arrival, or both'}), 400

    cache_key = f'airport:{iata}:{flight_type}'
    cached = _cache_get(cache_key)
    if cached is not None:
        return jsonify(cached), 200

    payload, error = _fetch_aviationstack_flights(iata, flight_type)
    if error:
        return jsonify({'error': error}), 502 if 'timed out' in error.lower() else 503

    _cache_set(cache_key, payload)
    return jsonify(payload), 200


LIVE_FLIGHTS_CACHE_TTL = 12

OPENSKY_TOKEN_URL = (
    'https://auth.opensky-network.org/auth/realms/opensky-network'
    '/protocol/openid-connect/token'
)
_opensky_token_cache = {'access_token': None, 'expires_at': 0}


def _get_opensky_access_token():
    """OAuth2 client-credentials token for OpenSky REST API."""
    client_id = (Config.OPENSKY_CLIENT_ID or '').strip()
    client_secret = (Config.OPENSKY_CLIENT_SECRET or '').strip()
    if not client_id or not client_secret:
        return None, None

    now = time.time()
    if (
        _opensky_token_cache.get('access_token')
        and _opensky_token_cache.get('expires_at', 0) > now + 60
    ):
        return _opensky_token_cache['access_token'], None

    try:
        response = requests.post(
            OPENSKY_TOKEN_URL,
            data={
                'grant_type': 'client_credentials',
                'client_id': client_id,
                'client_secret': client_secret,
            },
            headers={'Content-Type': 'application/x-www-form-urlencoded'},
            timeout=15,
        )
        if not response.ok:
            body = {}
            try:
                body = response.json()
            except Exception:
                pass
            msg = body.get('error_description') or body.get('error') or response.text[:200]
            return None, f'OpenSky auth failed: {msg}'

        data = response.json() or {}
        token = data.get('access_token')
        if not token:
            return None, 'OpenSky auth failed: no access_token'
        expires_in = int(data.get('expires_in') or 1800)
        _opensky_token_cache['access_token'] = token
        _opensky_token_cache['expires_at'] = now + expires_in
        return token, None
    except requests.Timeout:
        return None, 'OpenSky auth timed out'
    except requests.RequestException as exc:
        return None, f'OpenSky auth error: {exc}'


def _parse_opensky_state(row):
    """Map OpenSky state-vector array → flight object for the live map."""
    if not row or len(row) < 11:
        return None
    lon, lat = row[5], row[6]
    if lon is None or lat is None:
        return None
    callsign = (row[1] or '').strip() or None
    velocity = row[9]
    altitude = row[7] if row[7] is not None else row[13]
    return {
        'icao24': row[0],
        'callsign': callsign,
        'originCountry': row[2] or '—',
        'lon': float(lon),
        'lat': float(lat),
        'altitude': round(float(altitude), 1) if altitude is not None else None,
        'onGround': bool(row[8]),
        'velocity': round(float(velocity), 1) if velocity is not None else None,
        'heading': round(float(row[10]), 1) if row[10] is not None else 0,
        'verticalRate': round(float(row[11]), 1) if len(row) > 11 and row[11] is not None else None,
        'squawk': row[14] if len(row) > 14 else None,
        'airline': None,
        'registration': None,
        'aircraftType': None,
    }


def _first_num(item, *keys):
    for key in keys:
        val = item.get(key)
        if val is None or val == '':
            continue
        try:
            return float(val)
        except (TypeError, ValueError):
            continue
    return None


def _parse_skylink_aircraft(item):
    """Normalize SkyLink ADS-B aircraft → shared flight object (SI units)."""
    if not isinstance(item, dict):
        return None
    lat = _first_num(item, 'lat', 'latitude')
    lon = _first_num(item, 'lon', 'longitude', 'lng')
    if lat is None or lon is None:
        return None

    # SkyLink altitudes are typically feet; speeds knots; vertical rate fpm
    alt_ft = _first_num(item, 'altitude_baro', 'altitude', 'alt', 'baro_altitude')
    speed_kt = _first_num(item, 'ground_speed', 'velocity', 'gs', 'speed')
    heading = _first_num(item, 'heading', 'track', 'true_track') or 0
    vrate_fpm = _first_num(item, 'vertical_rate', 'baro_rate', 'vs')

    on_ground = item.get('is_on_ground')
    if on_ground is None:
        on_ground = item.get('on_ground')
    on_ground = bool(on_ground)

    callsign = (item.get('callsign') or item.get('flight') or '').strip() or None
    icao24 = (item.get('icao24') or item.get('hex') or item.get('icao') or '').strip().lower()
    if not icao24:
        icao24 = callsign or f'{lat:.3f},{lon:.3f}'

    return {
        'icao24': icao24,
        'callsign': callsign,
        'originCountry': item.get('origin_country') or item.get('country') or '—',
        'lon': float(lon),
        'lat': float(lat),
        'altitude': round(alt_ft / 3.28084, 1) if alt_ft is not None else None,
        'onGround': on_ground,
        'velocity': round(speed_kt / 1.94384, 1) if speed_kt is not None else None,
        'heading': round(float(heading), 1),
        'verticalRate': round(vrate_fpm / 196.85, 2) if vrate_fpm is not None else None,
        'squawk': item.get('squawk'),
        'airline': item.get('airline') or item.get('operator') or None,
        'registration': item.get('registration') or item.get('reg') or None,
        'aircraftType': item.get('aircraft_type') or item.get('type') or item.get('model') or None,
    }


def _skylink_headers():
    return {
        'x-rapidapi-key': Config.RAPIDAPI_KEY,
        'x-rapidapi-host': Config.RAPIDAPI_HOST or 'skylink-api.p.rapidapi.com',
        'Content-Type': 'application/json',
    }


def _fetch_skylink_states(bbox):
    """Fetch live aircraft from SkyLink ADS-B via RapidAPI."""
    if not Config.RAPIDAPI_KEY:
        return None, 'RAPIDAPI_KEY not set'

    # SkyLink bbox: lat1,lon1,lat2,lon2 (SW → NE)
    bbox_str = f"{bbox['lamin']},{bbox['lomin']},{bbox['lamax']},{bbox['lomax']}"
    base = f"https://{Config.RAPIDAPI_HOST or 'skylink-api.p.rapidapi.com'}"
    # v3.1 on RapidAPI has no /v3 prefix; also try /v3 for older docs
    paths = [
        f'/adsb/aircraft?bbox={bbox_str}',
        f'/v3/adsb/aircraft?bbox={bbox_str}',
    ]

    last_error = None
    for path in paths:
        try:
            response = requests.get(
                base + path,
                headers=_skylink_headers(),
                timeout=25,
            )
            if response.status_code == 403:
                body = {}
                try:
                    body = response.json()
                except Exception:
                    pass
                msg = body.get('message') or response.text or 'Forbidden'
                if 'not subscribed' in str(msg).lower():
                    return None, (
                        'SkyLink not subscribed on RapidAPI — open '
                        'https://rapidapi.com/skylink-api-skylink-api-default/api/skylink-api '
                        'and click Subscribe (FREE plan), then retry'
                    )
                return None, f'SkyLink forbidden: {msg}'
            if response.status_code == 429:
                return None, 'SkyLink rate limit reached — wait and retry'
            if response.status_code == 404:
                last_error = f'SkyLink path not found: {path}'
                continue
            if not response.ok:
                last_error = f'SkyLink HTTP {response.status_code}: {response.text[:200]}'
                continue

            data = response.json() or {}
            raw_list = (
                data.get('aircraft')
                or data.get('data')
                or data.get('flights')
                or data.get('states')
                or []
            )
            if isinstance(raw_list, dict):
                raw_list = raw_list.get('aircraft') or raw_list.get('data') or []

            flights = []
            for item in raw_list:
                parsed = _parse_skylink_aircraft(item)
                if parsed:
                    flights.append(parsed)

            return {
                'flights': flights,
                'count': len(flights),
                'time': int(time.time()),
                'source': 'skylink',
                'authenticated': True,
                'bbox': bbox,
            }, None
        except requests.Timeout:
            last_error = 'SkyLink timed out'
        except requests.RequestException as exc:
            last_error = str(exc)

    return None, last_error or 'SkyLink request failed'


def _fetch_opensky_states(bbox):
    """Fetch live aircraft from OpenSky Network (OAuth2 preferred, else anonymous)."""
    params = {
        'lamin': bbox['lamin'],
        'lomin': bbox['lomin'],
        'lamax': bbox['lamax'],
        'lomax': bbox['lomax'],
    }

    headers = {}
    auth = None
    authenticated = False

    token, token_error = _get_opensky_access_token()
    if token:
        headers['Authorization'] = f'Bearer {token}'
        authenticated = True
    elif Config.OPENSKY_USERNAME and Config.OPENSKY_PASSWORD:
        # Legacy basic auth (may be rejected by OpenSky)
        auth = (Config.OPENSKY_USERNAME, Config.OPENSKY_PASSWORD)
        authenticated = True
    elif token_error and (Config.OPENSKY_CLIENT_ID or Config.OPENSKY_CLIENT_SECRET):
        return None, token_error

    try:
        response = requests.get(
            'https://opensky-network.org/api/states/all',
            params=params,
            headers=headers or None,
            auth=auth,
            timeout=20,
        )
        if response.status_code == 401 and authenticated and Config.OPENSKY_CLIENT_ID:
            # Token expired mid-flight — force refresh once
            _opensky_token_cache['access_token'] = None
            _opensky_token_cache['expires_at'] = 0
            token, token_error = _get_opensky_access_token()
            if not token:
                return None, token_error or 'OpenSky token refresh failed'
            headers['Authorization'] = f'Bearer {token}'
            response = requests.get(
                'https://opensky-network.org/api/states/all',
                params=params,
                headers=headers,
                timeout=20,
            )
        if response.status_code == 429:
            return None, 'OpenSky rate limit reached — wait a few seconds and retry'
        if response.status_code == 401:
            return None, 'OpenSky credentials invalid — check OPENSKY_CLIENT_ID / OPENSKY_CLIENT_SECRET'
        if not response.ok:
            return None, f'OpenSky HTTP {response.status_code}'

        data = response.json() or {}
        flights = []
        for row in data.get('states') or []:
            parsed = _parse_opensky_state(row)
            if parsed:
                flights.append(parsed)

        return {
            'flights': flights,
            'count': len(flights),
            'time': data.get('time'),
            'source': 'opensky',
            'authenticated': authenticated,
            'bbox': bbox,
        }, None
    except requests.Timeout:
        return None, 'OpenSky timed out'
    except requests.RequestException as exc:
        return None, str(exc)


# Predefined coordinates for major Indian and international airports to avoid over-querying Aviationstack
AIRPORT_COORDS = {
    # Indian Airports
    'DEL': (28.5562, 77.1000, 'Indira Gandhi International Airport, New Delhi'),
    'BOM': (19.0896, 72.8656, 'Chhatrapati Shivaji Maharaj International Airport, Mumbai'),
    'BLR': (13.1986, 77.7066, 'Kempegowda International Airport, Bengaluru'),
    'HYD': (17.2403, 78.4294, 'Rajiv Gandhi International Airport, Hyderabad'),
    'MAA': (12.9941, 80.1709, 'Chennai International Airport, Chennai'),
    'CCU': (22.6547, 88.4467, 'Netaji Subhas Chandra Bose International Airport, Kolkata'),
    'GOI': (15.3808, 73.8314, 'Dabolim Airport, Goa'),
    'COK': (10.1520, 76.4019, 'Cochin International Airport, Kochi'),
    'TRV': (8.4821, 76.9200, 'Trivandrum International Airport, Thiruvananthapuram'),
    'AMD': (23.0772, 72.6347, 'Sardar Vallabhbhai Patel International Airport, Ahmedabad'),
    'PNQ': (18.5822, 73.9197, 'Pune Airport, Pune'),
    'NAG': (21.0922, 79.0582, 'Dr. Babasaheb Ambedkar International Airport, Nagpur'),
    'JAI': (26.8242, 75.8122, 'Jaipur International Airport, Jaipur'),
    'LKO': (26.7606, 80.8893, 'Chaudhary Charan Singh International Airport, Lucknow'),
    'VNS': (25.4497, 82.8595, 'Lal Bahadur Shastri International Airport, Varanasi'),
    'PAT': (25.5913, 85.0879, 'Jay Prakash Narayan Airport, Patna'),
    'GAU': (26.1061, 91.5859, 'Lokpriya Gopinath Bordoloi International Airport, Guwahati'),
    'IXR': (23.3142, 85.3218, 'Birsa Munda Airport, Ranchi'),
    'BBI': (20.2444, 85.8178, 'Biju Patnaik International Airport, Bhubaneswar'),
    'IXC': (30.6733, 76.7885, 'Chandigarh Airport, Chandigarh'),
    'SXR': (33.9873, 74.7741, 'Sheikh ul-Alam International Airport, Srinagar'),
    'IXL': (34.1359, 77.5465, 'Kushok Bakula Rimpochee Airport, Leh'),
    'IXB': (26.6812, 88.3286, 'Bagdogra Airport, Bagdogra'),
    'IXZ': (11.6410, 92.7297, 'Veer Savarkar International Airport, Port Blair'),
    'ATQ': (31.7096, 74.7973, 'Sri Guru Ram Dass Jee International Airport, Amritsar'),
    'IXE': (12.9613, 74.8892, 'Mangalore International Airport, Mangaluru'),
    'HBX': (15.3617, 75.0849, 'Hubballi Airport, Hubballi'),
    'MYQ': (12.2300, 76.6540, 'Mysuru Airport, Mysuru'),
    'BDQ': (22.3360, 73.2200, 'Vadodara Airport, Vadodara'),
    'STV': (21.1150, 72.7410, 'Surat Airport, Surat'),
    'RAJ': (22.3090, 70.7790, 'Rajkot Airport, Rajkot'),
    'BHO': (23.2878, 77.3378, 'Raja Bhoj Airport, Bhopal'),
    'IDR': (22.7220, 75.8010, 'Devi Ahilya Bai Holkar Airport, Indore'),
    
    # Major Global Airports
    'JFK': (40.6413, -73.7781, 'John F. Kennedy International Airport, New York'),
    'LHR': (51.4700, -0.4543, 'London Heathrow Airport, London'),
    'DXB': (25.2532, 55.3657, 'Dubai International Airport, Dubai'),
    'SIN': (1.3644, 103.9915, 'Singapore Changi Airport, Singapore'),
    'CDG': (49.0097, 2.5479, 'Charles de Gaulle Airport, Paris'),
    'FRA': (50.0379, 8.5622, 'Frankfurt Airport, Frankfurt'),
    'AMS': (52.3105, 4.7683, 'Amsterdam Airport Schiphol, Amsterdam'),
    'HND': (35.5494, 139.7798, 'Tokyo Haneda Airport, Tokyo'),
    'NRT': (35.7720, 140.3929, 'Narita International Airport, Tokyo'),
    'HKG': (22.3080, 113.9185, 'Hong Kong International Airport, Hong Kong'),
    'SYD': (-33.9461, 151.1772, 'Sydney Kingsford Smith Airport, Sydney'),
    'ICN': (37.4602, 126.4407, 'Incheon International Airport, Seoul'),
    'BKK': (13.6900, 100.7501, 'Suvarnabhumi Airport, Bangkok'),
    'KUL': (2.7456, 101.7072, 'Kuala Lumpur International Airport, Kuala Lumpur'),
    'LAX': (33.9416, -118.4085, 'Los Angeles International Airport, Los Angeles'),
    'ORD': (41.9742, -87.9073, 'O\'Hare International Airport, Chicago'),
    'DFW': (32.8998, -97.0403, 'Dallas/Fort Worth International Airport, Dallas'),
    'ATL': (33.6407, -84.4277, 'Hartsfield-Jackson Atlanta International Airport, Atlanta'),
    'SFO': (37.6213, -122.3790, 'San Francisco International Airport, San Francisco'),
    'IST': (41.2753, 28.7519, 'Istanbul Airport, Istanbul'),
    'FCO': (41.8003, 12.2389, 'Leonardo da Vinci-Fiumicino Airport, Rome'),
}


def _get_airport_info(iata):
    iata = (iata or '').strip().upper()
    if not iata or iata == '—':
        return None

    # 1. Local reference coordinate lookup
    if iata in AIRPORT_COORDS:
        lat, lng, name = AIRPORT_COORDS[iata]
        return {
            'iata': iata,
            'name': name,
            'lat': lat,
            'lng': lng,
        }

    # 2. Memory cache lookup
    cache_key = f'airport-info:{iata}'
    cached = _api_cache.get(cache_key)
    if cached:
        return cached['data']

    # 3. Aviationstack dynamic API fallback
    key = Config.AVIATIONSTACK_API_KEY
    if not key:
        return None

    try:
        response = requests.get(
            'http://api.aviationstack.com/v1/airports',
            params={'access_key': key, 'iata_code': iata},
            timeout=10,
        )
        if response.ok:
            data = response.json()
            items = data.get('data') or []
            if items:
                item = items[0]
                lat = float(item.get('latitude') or 0.0)
                lng = float(item.get('longitude') or 0.0)
                name = item.get('airport_name') or iata
                payload = {
                    'iata': iata,
                    'name': name,
                    'lat': lat,
                    'lng': lng,
                }
                _api_cache[cache_key] = {'ts': time.time(), 'data': payload}
                return payload
    except Exception:
        pass

    return None


def _haversine_km(lat1, lng1, lat2, lng2):
    from math import asin, cos, radians, sin, sqrt

    rlat1, rlng1, rlat2, rlng2 = map(radians, [lat1, lng1, lat2, lng2])
    dlat = rlat2 - rlat1
    dlng = rlng2 - rlng1
    a = sin(dlat / 2) ** 2 + cos(rlat1) * cos(rlat2) * sin(dlng / 2) ** 2
    return 6371.0 * 2 * asin(sqrt(a))


def _find_nearest_airport(lat, lng, max_km=2500, limit=1):
    try:
        lat = float(lat)
        lng = float(lng)
    except (TypeError, ValueError):
        return []

    ranked = []
    for iata, (alat, alng, name) in AIRPORT_COORDS.items():
        dist = _haversine_km(lat, lng, alat, alng)
        if dist <= max_km:
            ranked.append((dist, {
                'iata': iata,
                'name': name,
                'lat': alat,
                'lng': alng,
                'distanceKm': round(dist, 2),
                'label': name,
            }))

    ranked.sort(key=lambda item: item[0])
    return [item[1] for item in ranked[: max(1, int(limit or 1))]]


@route_bp.route('/nearest/airport', methods=['GET'])
def nearest_airport():
    """Nearest airport to a lat/lng point."""
    lat = request.args.get('lat')
    lng = request.args.get('lng')
    if lat is None or lng is None:
        return jsonify({'error': 'lat and lng query parameters required'}), 400

    limit = request.args.get('limit', 1)
    max_km = request.args.get('max_km', 2500)
    try:
        limit = max(1, min(int(limit), 5))
        max_km = float(max_km)
    except (TypeError, ValueError):
        limit, max_km = 1, 2500.0

    matches = _find_nearest_airport(lat, lng, max_km=max_km, limit=limit)
    if not matches:
        return jsonify({'error': 'No airport found near this location'}), 404

    payload = {
        'query': {'lat': float(lat), 'lng': float(lng)},
        'nearest': matches[0],
        'matches': matches,
    }
    return jsonify(payload), 200


@route_bp.route('/nearest/station', methods=['GET'])
def nearest_station():
    """Nearest railway station to a lat/lng point."""
    lat = request.args.get('lat')
    lng = request.args.get('lng')
    if lat is None or lng is None:
        return jsonify({'error': 'lat and lng query parameters required'}), 400

    limit = request.args.get('limit', 1)
    max_km = request.args.get('max_km', 800)
    try:
        limit = max(1, min(int(limit), 5))
        max_km = float(max_km)
    except (TypeError, ValueError):
        limit, max_km = 1, 800.0

    matches = find_nearest_station(lat, lng, max_km=max_km, limit=limit)
    if not matches:
        return jsonify({'error': 'No station found near this location'}), 404

    payload = {
        'query': {'lat': float(lat), 'lng': float(lng)},
        'nearest': matches[0],
        'matches': matches,
    }
    return jsonify(payload), 200


@route_bp.route('/live/summary', methods=['GET'])
def live_summary():
    """Counts for command center — flights over India + trains at default hubs."""
    cache_key = 'live-summary'
    cached = _api_cache.get(cache_key)
    if cached and time.time() - cached['ts'] < 20:
        return jsonify(cached['data']), 200

    india_bbox = {'lamin': 6, 'lomin': 68, 'lamax': 37, 'lomax': 98}
    flight_payload, flight_error = _fetch_opensky_states(india_bbox)
    flight_count = len((flight_payload or {}).get('flights') or [])

    train_payload = _live_trains_from_hubs(DEFAULT_TRAIN_HUBS)
    train_count = train_payload.get('count') or len(train_payload.get('trains') or [])

    payload = {
        'flights': {
            'count': flight_count,
            'region': 'India',
            'source': (flight_payload or {}).get('source') or 'opensky',
            'error': flight_error,
        },
        'trains': {
            'count': train_count,
            'hubs': train_payload.get('hubs') or DEFAULT_TRAIN_HUBS,
            'source': train_payload.get('source') or 'ntes-station-boards',
            'note': train_payload.get('note'),
        },
        'time': int(time.time()),
    }
    _api_cache[cache_key] = {'ts': time.time(), 'data': payload}
    return jsonify(payload), 200


@route_bp.route('/flights/track', methods=['GET'])
def track_live_flight():
    """Track a flight by callsign (ICAO or IATA) to get route details."""
    callsign = request.args.get('callsign', '').strip().upper()
    if not callsign:
        return jsonify({'error': 'callsign query parameter required'}), 400

    key = Config.AVIATIONSTACK_API_KEY
    if not key:
        return jsonify({'error': 'Aviationstack API key not configured'}), 501

    cache_key = f'flight-track:{callsign}'
    cached = _api_cache.get(cache_key)
    if cached and time.time() - cached['ts'] < 60:
        return jsonify(cached['data']), 200

    params = {'access_key': key, 'limit': 5}
    if len(callsign) >= 3 and callsign[:3].isalpha() and callsign[3:].isdigit():
        params['flight_icao'] = callsign
    else:
        params['flight_iata'] = callsign

    try:
        response = requests.get('http://api.aviationstack.com/v1/flights', params=params, timeout=15)
        if not response.ok:
            return jsonify({'error': f'Aviationstack HTTP {response.status_code}'}), 502
        data = response.json()
        items = data.get('data') or []
        
        if not items and 'flight_icao' in params:
            # Try flight_iata as fallback
            params.pop('flight_icao')
            params['flight_iata'] = callsign
            response = requests.get('http://api.aviationstack.com/v1/flights', params=params, timeout=15)
            data = response.json()
            items = data.get('data') or []

        if not items:
            return jsonify({'error': f'Route not found for callsign {callsign}'}), 404

        # Sort items: active first, then scheduled, then others
        def sort_key(item):
            status = (item.get('flight_status') or '').lower()
            if status == 'active': return 0
            if status == 'scheduled': return 1
            return 2
        items.sort(key=sort_key)
        item = items[0]

        dep = item.get('departure') or {}
        arr = item.get('arrival') or {}
        flight = item.get('flight') or {}
        airline = item.get('airline') or {}

        dep_iata = dep.get('iata') or '—'
        arr_iata = arr.get('iata') or '—'

        payload = {
            'callsign': callsign,
            'flightNo': flight.get('iata') or flight.get('icao') or callsign,
            'airline': airline.get('name') or '—',
            'status': item.get('flight_status') or '—',
            'source': dep_iata,
            'sourceName': dep.get('airport') or '—',
            'destination': arr_iata,
            'destinationName': arr.get('airport') or '—',
            'depTime': _format_aviation_time(dep.get('estimated') or dep.get('scheduled')),
            'arrTime': _format_aviation_time(arr.get('estimated') or arr.get('scheduled')),
            'delayDep': dep.get('delay') or 0,
            'delayArr': arr.get('delay') or 0,
            'sourceCoords': _get_airport_info(dep_iata),
            'destCoords': _get_airport_info(arr_iata),
        }

        _api_cache[cache_key] = {'ts': time.time(), 'data': payload}
        return jsonify(payload), 200

    except Exception as exc:
        return jsonify({'error': str(exc)}), 502


@route_bp.route('/flights/live', methods=['GET'])
def get_live_flights():
    """
    Live aircraft positions (FlightRadar24-style).
    Prefers OpenSky (free OAuth) when configured; optional SkyLink fallback.
    Query: lamin, lomin, lamax, lomax (optional; default = India-centered box)
    """
    try:
        lamin = float(request.args.get('lamin', 6.0))
        lomin = float(request.args.get('lomin', 68.0))
        lamax = float(request.args.get('lamax', 37.0))
        lomax = float(request.args.get('lomax', 98.0))
    except (TypeError, ValueError):
        return jsonify({'error': 'bbox params must be numbers'}), 400

    if not (-90 <= lamin < lamax <= 90 and -180 <= lomin < lomax <= 180):
        return jsonify({'error': 'invalid bounding box'}), 400

    if (lamax - lamin) > 90 or (lomax - lomin) > 180:
        return jsonify({'error': 'bounding box too large — zoom in or pick a region'}), 400

    bbox = {
        'lamin': round(lamin, 4),
        'lomin': round(lomin, 4),
        'lamax': round(lamax, 4),
        'lomax': round(lomax, 4),
    }
    cache_key = f"live:{bbox['lamin']}:{bbox['lomin']}:{bbox['lamax']}:{bbox['lomax']}"
    cached = _api_cache.get(cache_key)
    if cached and time.time() - cached['ts'] < LIVE_FLIGHTS_CACHE_TTL:
        return jsonify(cached['data']), 200

    payload = None
    errors = []

    # Primary: OpenSky (free)
    payload, error = _fetch_opensky_states(bbox)
    if error:
        errors.append(error)
        payload = None

    # Optional: SkyLink if OpenSky failed and RapidAPI key exists
    if payload is None and Config.RAPIDAPI_KEY:
        payload, error = _fetch_skylink_states(bbox)
        if error:
            errors.append(error)
            payload = None

    if payload is None:
        msg = errors[0] if errors else 'No live flight source available'
        status = 403 if 'not subscribed' in msg.lower() else (429 if 'rate limit' in msg.lower() else 502)
        return jsonify({'error': msg, 'tried': errors}), status

    if errors:
        payload['fallbackNote'] = errors[0]

    _api_cache[cache_key] = {'ts': time.time(), 'data': payload}
    return jsonify(payload), 200


@route_bp.route('/railway/photos', methods=['GET'])
def get_railway_photos():
    """Railway station photo gallery via Wikimedia Commons."""
    code = request.args.get('code', '').strip().upper()
    name = request.args.get('name', '').strip()
    city = request.args.get('city', '').strip()
    if not code:
        return jsonify({'error': 'code query required (station code, e.g. SBC)'}), 400

    cache_key = f'railway-photos:{code}:{name}:{city}'
    cached = _cache_get(cache_key)
    if cached is not None:
        return jsonify(cached), 200

    photos = _fetch_wikimedia_railway_photos(name, city, code)
    payload = {
        'code': code,
        'name': name,
        'city': city,
        'photos': photos,
        'count': len(photos),
        'live': bool(photos),
        'source': 'wikimedia-commons',
        'apiUrl': WIKIMEDIA_COMMONS_API,
        'categoryUrl': 'https://commons.wikimedia.org/wiki/Category:Railway_stations_in_India',
        'docsUrl': 'https://commons.wikimedia.org/wiki/Commons:API/MediaWiki',
    }
    _cache_set(cache_key, payload)
    return jsonify(payload), 200


@route_bp.route('/railway/stations/states', methods=['GET'])
def get_railway_states():
    """All Indian states/UTs with railway station counts (~8,990 stations)."""
    cache_key = 'railway:states'
    cached = _cache_get(cache_key)
    if cached is not None:
        return jsonify(cached), 200

    payload = {
        'states': get_state_summary(),
        'totalStations': total_station_count(),
        'source': 'datameet-railways',
        'datasetUrl': 'https://github.com/datameet/railways',
    }
    _cache_set(cache_key, payload)
    return jsonify(payload), 200


@route_bp.route('/railway/stations', methods=['GET'])
def list_railway_stations():
    """Search/list railway stations by state, name, or code."""
    state = request.args.get('state', '').strip()
    query = request.args.get('q', '').strip()
    limit = request.args.get('limit', '80')
    offset = request.args.get('offset', '0')

    stations, total = search_stations(state=state or None, query=query or None, limit=limit, offset=offset)
    return jsonify({
        'stations': stations,
        'total': total,
        'limit': int(limit or 80),
        'offset': int(offset or 0),
        'state': state or None,
        'query': query or None,
    }), 200


@route_bp.route('/railway/stations/<code>', methods=['GET'])
def get_railway_station_detail(code):
    """Single station metadata by code (e.g. SBC, NDLS)."""
    station = get_station_by_code(code)
    if not station:
        return jsonify({'error': f'Station not found: {code}'}), 404
    return jsonify({'station': station}), 200


@route_bp.route('/railway/station', methods=['GET'])
def get_railway_station_trains():
    """Live station board — Indian Rail API, IRCTC Connect, or NTES fallback (55s live TTL)."""
    code = request.args.get('code', '').strip().upper()
    hours = request.args.get('hours', '4').strip()
    if not code:
        return jsonify({'error': 'code query required (station code, e.g. SBC)'}), 400
    if hours not in ('2', '4'):
        hours = '4'

    cache_key = f'rail-live:{code}:{hours}'
    cached = _api_cache.get(cache_key)
    if cached and time.time() - cached['ts'] < 55:
        return jsonify(cached['data']), 200

    payload, error = _fetch_railway_station_trains(code, hours)
    if error:
        return jsonify({'error': error}), 502 if 'timed out' in str(error).lower() else 503

    station_meta = get_station_by_code(code)
    if station_meta:
        payload['station'] = station_meta

    _api_cache[cache_key] = {'ts': time.time(), 'data': payload}
    return jsonify(payload), 200


LIVE_TRAINS_CACHE_TTL = 55

# Geographically spread 45-hub India grid covering every railway zone & state
DEFAULT_TRAIN_HUBS = [
    'NDLS', 'JAT', 'ASR', 'UMB', 'AGC', 'LKO', 'CNB', 'PRYJ', 'BSB', 'GKP',
    'JP', 'JU', 'BKN', 'UDZ', 'KOTA',
    'ADI', 'RJT', 'BRC', 'ST', 'BCT', 'CSTM', 'PUNE', 'NGP',
    'BPL', 'JBP', 'INDB', 'GWL', 'BSP', 'R',
    'HWH', 'SDAH', 'PNBE', 'BBS', 'RNC', 'TATA', 'NJP', 'GHY',
    'SC', 'WL', 'BZA', 'VSKP', 'MAS', 'SBC', 'MYS', 'ERS', 'TVC', 'MAO',
]


def _station_coords(code):
    code = (code or '').strip().upper()
    db_code = 'CSTM' if code == 'CSMT' else code
    station = get_station_by_code(db_code)
    if not station:
        station = get_station_by_code(code)
    if not station:
        return None, None, None
    lat, lng = station.get('lat'), station.get('lng')
    if lat is None or lng is None:
        return None, None, station.get('name')
    return float(lat), float(lng), station.get('name') or code


def _jitter_coords(lat, lng, seed_text, scale=0.045):
    """Spread trains smoothly around a hub/corridor so icons don't overlap on the same pixel."""
    seed = sum((idx + 1) * ord(c) for idx, c in enumerate(seed_text or 'x'))
    dlat = ((seed % 19) - 9) * (scale / 9.0)
    dlng = (((seed // 7) % 19) - 9) * (scale / 9.0)
    return round(lat + dlat, 5), round(lng + dlng, 5)


def _bearing_degrees(lat1, lng1, lat2, lng2):
    if lat1 is None or lng1 is None or lat2 is None or lng2 is None:
        return 0
    if lat1 == lat2 and lng1 == lng2:
        return 0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dl = math.radians(lng2 - lng1)
    y = math.sin(dl) * math.cos(p2)
    x = math.cos(p1) * math.sin(p2) - math.sin(p1) * math.cos(p2) * math.cos(dl)
    return round((math.degrees(math.atan2(y, x)) + 360) % 360, 1)


def _haversine_km_local(lat1, lng1, lat2, lng2):
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lng2 - lng1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 6371.0 * 2 * math.atan2(math.sqrt(a), math.sqrt(1 - a))


def _estimate_train_speed_kmh(route_stops, last_code, next_code, last_lat, last_lng, next_lat, next_lng, train_no):
    """Estimate live corridor speed (km/h) from schedule distance/time between stops."""
    if last_lat is None or next_lat is None or last_code == next_code:
        return 0

    dist_km = _haversine_km_local(last_lat, last_lng, next_lat, next_lng) * 1.18
    last_stop = next((s for s in (route_stops or []) if s.get('code') == last_code), None)
    next_stop = next((s for s in (route_stops or []) if s.get('code') == next_code), None)

    dep_min = _parse_hhmm_minutes(last_stop.get('etd') or last_stop.get('std')) if last_stop else None
    arr_min = _parse_hhmm_minutes(next_stop.get('eta') or next_stop.get('sta')) if next_stop else None
    if dep_min is not None and arr_min is not None:
        if arr_min <= dep_min:
            arr_min += 1440
        hours = (arr_min - dep_min) / 60.0
        if 0.08 <= hours <= 24:
            spd = round(dist_km / hours)
            if 25 <= spd <= 135:
                return spd

    seed = sum(ord(c) for c in str(train_no or '12000'))
    return 58 + (seed % 38)


def _apply_train_segment_position(
    base_lat,
    base_lng,
    next_lat,
    next_lng,
    next_code,
    last_code,
    train_no,
    segment_progress=0.45,
):
    """Place train between last and next station (station-based simulation)."""
    progress = 0.0
    lat, lng = base_lat, base_lng
    if (
        next_lat is not None
        and next_lng is not None
        and next_code
        and next_code != last_code
    ):
        progress = float(segment_progress)
        lat = base_lat + (next_lat - base_lat) * progress
        lng = base_lng + (next_lng - base_lng) * progress

    lat, lng = _jitter_coords(lat, lng, train_no)
    return {
        'lat': lat,
        'lng': lng,
        'lastLat': base_lat,
        'lastLng': base_lng,
        'nextLat': next_lat,
        'nextLng': next_lng,
        'segmentProgress': progress,
        'progressPercent': round(progress * 100, 1),
    }


def _ntes_date_today():
    return time.strftime('%d-%b-%Y')


def _extract_ntes_route_stops(raw, last_code, next_code):
    """Normalize station-by-station stops from NTES ShowFullRunJson / schedule."""
    if not isinstance(raw, dict):
        return [], []

    items = (
        raw.get('Stations')
        or raw.get('VStations')
        or raw.get('TrainRoute')
        or raw.get('Route')
        or raw.get('stations')
        or raw.get('route')
        or []
    )
    if not isinstance(items, list):
        return [], []

    stops = []
    polyline = []
    last_idx = -1
    next_idx = -1

    for idx, item in enumerate(items):
        if not isinstance(item, dict):
            continue
        code = str(
            item.get('STN')
            or item.get('StationCode')
            or item.get('stationCode')
            or item.get('stnCode')
            or ''
        ).strip().upper()
        if not code:
            continue

        slat, slng, db_name = _station_coords(code)
        name = str(
            item.get('STNN')
            or item.get('StationName')
            or item.get('stationName')
            or item.get('stnName')
            or db_name
            or code
        ).strip()

        arr_flag = str(item.get('ARRFLAG') or item.get('arrFlag') or '').strip().lower() in ('1', 'y', 'yes', 'true')
        dep_flag = str(item.get('DEPFLAG') or item.get('depFlag') or '').strip().lower() in ('1', 'y', 'yes', 'true')
        if code == last_code:
            last_idx = len(stops)
        if code == next_code and next_idx == -1:
            next_idx = len(stops)

        sta = _railway_time_only(item.get('STA') or item.get('SchArr') or item.get('schArrTime'))
        std = _railway_time_only(item.get('STD') or item.get('SchDep') or item.get('schDepTime'))
        eta = _railway_time_only(item.get('ETA') or item.get('ACTARR') or item.get('ActArr') or item.get('actArr'))
        etd = _railway_time_only(item.get('ETD') or item.get('ACTDEP') or item.get('ActDep') or item.get('actDep'))
        pf = str(item.get('PF') or item.get('Platform') or item.get('platform') or '—').strip() or '—'
        delay_val = item.get('DELAYARR') or item.get('DelayArr') or item.get('DELAYDEP') or item.get('DelayDep') or ''
        dist_val = item.get('DIST') or item.get('Distance') or item.get('distance')
        day_val = item.get('DAYCNT') or item.get('Day') or item.get('day')

        if slat is not None and slng is not None:
            polyline.append([slat, slng])

        stops.append({
            'code': code,
            'name': name,
            'lat': slat,
            'lng': slng,
            'sta': sta,
            'std': std,
            'eta': eta,
            'etd': etd,
            'platform': pf,
            'delay': str(delay_val or '').strip() or 'On Time',
            'distanceKm': dist_val,
            'day': day_val,
            'arrived': arr_flag,
            'departed': dep_flag,
            'passed': False,
            'isCurrent': False,
            'isNext': False,
        })

    if last_idx >= 0:
        for i, st in enumerate(stops):
            st['passed'] = i < last_idx
            st['isCurrent'] = i == last_idx
            st['isNext'] = i == (next_idx if next_idx >= 0 else last_idx + 1)
    else:
        for i, st in enumerate(stops):
            st['passed'] = bool(st['departed'])
            if st['arrived'] and not st['departed']:
                st['isCurrent'] = True

    return stops, polyline


def _parse_hhmm_minutes(time_str):
    text = str(time_str or '').strip()
    m = re.match(r'^(\d{1,2}):(\d{2})', text)
    if not m:
        return None
    hh, mm = int(m.group(1)), int(m.group(2))
    if 0 <= hh <= 23 and 0 <= mm <= 59:
        return hh * 60 + mm
    return None


def _compute_segment_progress(route_stops, last_code, next_code):
    """Estimate fraction between lastStation and nextStation using real IST clock + ETA/ETD."""
    if not route_stops or not last_code or not next_code or last_code == next_code:
        return 0.45

    last_stop = next((s for s in route_stops if s.get('code') == last_code), None)
    next_stop = next((s for s in route_stops if s.get('code') == next_code), None)
    if not last_stop or not next_stop:
        return 0.45

    dep_min = _parse_hhmm_minutes(last_stop.get('etd') or last_stop.get('std'))
    arr_min = _parse_hhmm_minutes(next_stop.get('eta') or next_stop.get('sta'))
    if dep_min is None or arr_min is None:
        return 0.45

    ist_now = datetime.now(timezone(timedelta(hours=5, minutes=30)))
    now_min = ist_now.hour * 60 + ist_now.minute

    if arr_min < dep_min:
        arr_min += 1440
        if now_min < dep_min - 360:
            now_min += 1440

    span = arr_min - dep_min
    if span <= 0:
        return 0.45

    ratio = (now_min - dep_min) / span
    return round(max(0.08, min(0.92, ratio)), 3)


def _parse_ntes_live_track(data, train_no, schedule_raw=None):
    """Map NTES live_status payload → train map object with coordinates + full route timeline."""
    if not isinstance(data, dict):
        return None

    last_code = (data.get('LSTN') or '').strip().upper()
    next_code = (data.get('NSTN') or data.get('NPSTN') or '').strip().upper()
    lat, lng, last_name = _station_coords(last_code)
    if lat is None:
        # Fall back to next stoppage if last station missing from dataset
        lat, lng, last_name = _station_coords(next_code)
        if last_code:
            last_name = data.get('LSTNN') or last_name
        last_code = next_code or last_code

    if lat is None:
        return None

    route_stops, route_polyline = _extract_ntes_route_stops(data, last_code, next_code)
    if not route_stops and schedule_raw:
        route_stops, route_polyline = _extract_ntes_route_stops(schedule_raw, last_code, next_code)

    progress = _compute_segment_progress(route_stops, last_code, next_code)
    next_lat, next_lng, next_name = _station_coords(next_code)
    segment = _apply_train_segment_position(
        lat,
        lng,
        next_lat,
        next_lng,
        next_code,
        last_code,
        train_no,
        segment_progress=progress,
    )
    lat = segment['lat']
    lng = segment['lng']
    heading = _bearing_degrees(segment['lastLat'], segment['lastLng'], segment['nextLat'], segment['nextLng'])
    speed_kmh = _estimate_train_speed_kmh(
        route_stops, last_code, next_code,
        segment['lastLat'], segment['lastLng'],
        segment['nextLat'], segment['nextLng'],
        train_no,
    )
    delay = data.get('LDEL')
    try:
        delay_min = int(delay) if delay is not None and str(delay).strip() != '' else 0
    except (TypeError, ValueError):
        delay_min = 0

    status = data.get('CPOS') or data.get('LASTUPD') or data.get('LUPDFULL') or '—'
    if delay_min > 0:
        status_label = f'Delayed {delay_min}m'
    else:
        status_label = 'On Time'

    return {
        'trainNo': str(data.get('TN') or train_no),
        'name': str(data.get('TNM') or data.get('TNH') or '—'),
        'status': status_label,
        'statusNote': status,
        'delayMin': delay_min,
        'speedKmh': speed_kmh,
        'heading': heading,
        'lastStation': last_code or '—',
        'lastStationName': data.get('LSTNN') or last_name or '—',
        'nextStation': next_code or '—',
        'nextStationName': data.get('NSTNN') or data.get('NPSTNN') or next_name or '—',
        'source': str(data.get('SRC') or '—'),
        'destination': str(data.get('DSTN') or '—'),
        'sourceName': str(data.get('SRCN') or '—'),
        'destinationName': str(data.get('DSTNN') or '—'),
        'lat': lat,
        'lng': lng,
        'lastLat': segment['lastLat'],
        'lastLng': segment['lastLng'],
        'nextLat': segment['nextLat'],
        'nextLng': segment['nextLng'],
        'segmentProgress': segment['segmentProgress'],
        'progressPercent': segment['progressPercent'],
        'routeStations': route_stops,
        'routePolyline': route_polyline,
        'updated': data.get('LUPDT') or data.get('LTIME') or '—',
        'hub': last_code,
    }


def _fetch_ntes_track_train(train_no, date_str=None):
    try:
        from ntes import NTESClient
    except ImportError:
        return None, 'ntes-client not installed'

    date_str = date_str or _ntes_date_today()
    try:
        client = NTESClient()
        raw = client.live_status(str(train_no), date_str)
        sched_raw = None
        if isinstance(raw, dict) and not (
            raw.get('Stations') or raw.get('VStations') or raw.get('TrainRoute') or raw.get('stations')
        ):
            try:
                sched_raw = client.schedule(str(train_no), date_str)
            except Exception:
                sched_raw = None
        parsed = _parse_ntes_live_track(raw, train_no, schedule_raw=sched_raw)
        if not parsed:
            return None, 'Could not place train on map (station coordinates missing)'
        parsed['sourceApi'] = 'ntes'
        parsed['date'] = date_str
        return parsed, None
    except Exception as exc:
        return None, str(exc)


def _fetch_irctc_track_train(train_no, date_str=None):
    """Optional RailKit trackTrain REST (when SSL/API available)."""
    key = Config.IRCTC_CONNECT_API_KEY
    if not key:
        return None, None

    date_str = date_str or time.strftime('%d-%m-%Y')
    paths = [
        f'/api/trackTrain/{train_no}/{date_str}',
        f'/api/trackTrain/{train_no}',
    ]
    last_error = None
    for path in paths:
        headers = _irctc_connect_headers('GET', path, key)
        try:
            response = requests.get(f'{IRCTC_CONNECT_BASE}{path}', headers=headers, timeout=15)
            if response.status_code == 404:
                continue
            if not response.ok:
                last_error = f'IRCTC track HTTP {response.status_code}'
                continue
            body = response.json() or {}
            data = body.get('data') if isinstance(body, dict) else None
            if not data and isinstance(body, dict) and body.get('trainNo'):
                data = body
            if not data:
                last_error = 'IRCTC track returned empty data'
                continue
            code = (
                data.get('currentStationCode')
                or data.get('lastStationCode')
                or data.get('LSTN')
                or ''
            )
            code = str(code).strip().upper()
            base_lat, base_lng, name = _station_coords(code)
            if base_lat is None:
                return None, 'Could not place train on map (station coordinates missing)'
            next_code = str(data.get('nextStationCode') or '').strip().upper()
            next_lat, next_lng, next_name = _station_coords(next_code)
            segment = _apply_train_segment_position(
                base_lat,
                base_lng,
                next_lat,
                next_lng,
                next_code,
                code,
                train_no,
            )
            return {
                'trainNo': str(data.get('trainNo') or train_no),
                'name': str(data.get('trainName') or '—'),
                'status': str(data.get('statusNote') or data.get('status') or '—'),
                'statusNote': str(data.get('statusNote') or '—'),
                'delayMin': int(data.get('delay') or data.get('delayMin') or 0) if str(data.get('delay') or '').isdigit() else 0,
                'lastStation': code or '—',
                'lastStationName': name or '—',
                'nextStation': next_code or '—',
                'nextStationName': str(data.get('nextStationName') or next_name or '—'),
                'source': '—',
                'destination': '—',
                'sourceName': '—',
                'destinationName': '—',
                'lat': segment['lat'],
                'lng': segment['lng'],
                'lastLat': segment['lastLat'],
                'lastLng': segment['lastLng'],
                'nextLat': segment['nextLat'],
                'nextLng': segment['nextLng'],
                'segmentProgress': segment['segmentProgress'],
                'progressPercent': segment['progressPercent'],
                'updated': '—',
                'hub': code,
                'sourceApi': 'irctc-connect',
                'date': date_str,
            }, None
        except requests.RequestException as exc:
            last_error = str(exc)
    return None, last_error


def _track_train(train_no, date_str=None):
    payload, error = _fetch_ntes_track_train(train_no, date_str)
    if payload:
        return payload, None
    irctc_payload, irctc_error = _fetch_irctc_track_train(train_no, date_str)
    if irctc_payload:
        return irctc_payload, None
    return None, error or irctc_error or 'Train tracking unavailable'


def _fetch_single_hub_board(code):
    code = (code or '').strip().upper()
    if not code:
        return code, None, None, None, 'empty code'
    lat, lng, station_name = _station_coords(code)
    if lat is None:
        return code, None, None, None, f'{code}: no coordinates'

    board, error = _fetch_ntes_station(code, 4)
    if board is None:
        board, error = _fetch_railway_station_trains(code, 4)
    if error or not board:
        return code, lat, lng, station_name, error or 'empty'
    return code, lat, lng, station_name, board


def _enrich_live_train_status(train_no):
    """Fetch live corridor status (cached 50s) for one train during full-India 50-train load."""
    date_str = _ntes_date_today()
    cache_key = f'train-track:{train_no}:{date_str}'
    cached = _api_cache.get(cache_key)
    if cached and time.time() - cached['ts'] < 50:
        return cached['data']

    payload, _ = _fetch_ntes_track_train(train_no, date_str)
    if payload:
        _api_cache[cache_key] = {'ts': time.time(), 'data': payload}
    return payload


def _live_trains_from_hubs(hub_codes, limit=200, enrich=True, enrich_limit=80):
    """
    Aggregate live station boards across India in parallel, pick up to `limit` (200)
    geographically spread unique trains round-robin, and enrich the top `enrich_limit`
    corridor trains with real last->next station tracking, heading & speed.
    """
    trains_by_no = {}
    station_boards = []
    hub_queues = []
    hubs_ok = []
    errors = []

    cleaned = [c.strip().upper() for c in hub_codes if c and c.strip()]
    results_by_code = {}
    with ThreadPoolExecutor(max_workers=min(16, max(1, len(cleaned)))) as pool:
        futures = {pool.submit(_fetch_single_hub_board, code): code for code in cleaned}
        for fut in as_completed(futures):
            code = futures[fut]
            try:
                results_by_code[code] = fut.result()
            except Exception as exc:
                results_by_code[code] = (code, None, None, None, str(exc))

    for code in cleaned:
        _, lat, lng, station_name, board_or_err = results_by_code.get(code, (code, None, None, None, 'missing'))
        if not isinstance(board_or_err, dict):
            errors.append(f'{code}: {board_or_err}')
            continue

        board = board_or_err
        hubs_ok.append(code)
        station_trains = board.get('trains') or []
        station_boards.append({
            'code': code,
            'name': station_name or code,
            'lat': lat,
            'lng': lng,
            'trainCount': len(station_trains),
            'trains': station_trains[:40],
        })

        per_hub_items = []
        for item in station_trains:
            train_no = str(item.get('trainNo') or '').strip()
            if not train_no or train_no == '—':
                continue
            per_hub_items.append((code, lat, lng, station_name, board.get('source') or 'station-board', item))
        if per_hub_items:
            hub_queues.append(per_hub_items)

    # Round-robin across all Indian hubs so the 50 trains cover every region of India
    picked_nos = []
    picked_set = set()
    idx = 0
    while len(picked_nos) < limit:
        added_this_round = False
        for queue in hub_queues:
            if idx >= len(queue):
                continue
            code, lat, lng, station_name, src_api, item = queue[idx]
            train_no = str(item.get('trainNo') or '').strip()
            if train_no and train_no not in picked_set:
                picked_set.add(train_no)
                picked_nos.append(train_no)
                tlat, tlng = _jitter_coords(lat, lng, train_no, scale=0.22)
                seed_spd = 52 + (sum(ord(c) for c in train_no) % 42)
                seed_hdg = (sum(ord(c) for c in train_no) * 37) % 360
                trains_by_no[train_no] = {
                    'trainNo': train_no,
                    'name': item.get('name') or '—',
                    'status': item.get('status') or '—',
                    'statusNote': f"At / near {station_name or code}",
                    'delayMin': 0,
                    'speedKmh': seed_spd,
                    'heading': seed_hdg,
                    'lastStation': code,
                    'lastStationName': station_name or code,
                    'nextStation': item.get('destination') or '—',
                    'nextStationName': item.get('destination') or '—',
                    'source': item.get('source') or '—',
                    'destination': item.get('destination') or '—',
                    'sourceName': item.get('source') or '—',
                    'destinationName': item.get('destination') or '—',
                    'platform': item.get('platform') or '—',
                    'dep': item.get('dep') or '—',
                    'arr': item.get('arr') or '—',
                    'lat': tlat,
                    'lng': tlng,
                    'hub': code,
                    'sourceApi': src_api,
                }
                added_this_round = True
                if len(picked_nos) >= limit:
                    break
        if not added_this_round:
            break
        idx += 1

    enriched_count = 0
    to_enrich = picked_nos[:max(0, min(len(picked_nos), enrich_limit))]
    if enrich and to_enrich:
        with ThreadPoolExecutor(max_workers=min(24, len(to_enrich))) as pool:
            fut_map = {pool.submit(_enrich_live_train_status, tno): tno for tno in to_enrich}
            for fut in as_completed(fut_map):
                tno = fut_map[fut]
                try:
                    live_info = fut.result()
                    if live_info and tno in trains_by_no:
                        trains_by_no[tno] = {**trains_by_no[tno], **live_info}
                        enriched_count += 1
                except Exception:
                    pass

    ordered_trains = [trains_by_no[tno] for tno in picked_nos if tno in trains_by_no]
    return {
        'trains': ordered_trains,
        'count': len(ordered_trains),
        'enrichedCount': enriched_count,
        'stationBoards': station_boards,
        'hubs': hubs_ok,
        'hubErrors': errors[:8],
        'note': f'{len(ordered_trains)} live Indian Railways trains across {len(hubs_ok)} hubs (1-min updates).',
        'source': 'ntes-india-live',
        'time': int(time.time()),
    }


@route_bp.route('/trains/live', methods=['GET'])
def get_live_trains():
    """
    Live India train map — 200 real trains spread across 45+ India hubs (default),
    with parallel NTES corridor enrichment, speed & full station boards.
    Query: hubs=NDLS,CSTM,... (optional), limit=200 (optional, max 320), enrich=1|0
    """
    raw_hubs = request.args.get('hubs', '').strip()
    if raw_hubs:
        hubs = [h.strip().upper() for h in raw_hubs.split(',') if h.strip()][:50]
    else:
        hubs = list(DEFAULT_TRAIN_HUBS)

    try:
        limit = max(10, min(int(request.args.get('limit', '200')), 320))
    except (TypeError, ValueError):
        limit = 200
    enrich = request.args.get('enrich', '1').strip() != '0'

    cache_key = f"trains-live:{','.join(hubs)}:{limit}:{int(enrich)}"
    cached = _api_cache.get(cache_key)
    if cached and time.time() - cached['ts'] < LIVE_TRAINS_CACHE_TTL:
        return jsonify(cached['data']), 200

    payload = _live_trains_from_hubs(hubs, limit=limit, enrich=enrich, enrich_limit=min(80, limit))
    if not payload['trains'] and payload.get('hubErrors'):
        return jsonify({
            'error': 'Could not load live trains from hubs',
            'hubErrors': payload['hubErrors'],
        }), 502

    _api_cache[cache_key] = {'ts': time.time(), 'data': payload}
    return jsonify(payload), 200


@route_bp.route('/trains/search', methods=['GET'])
def search_live_trains_by_query():
    """Search Indian trains by train number or train name (Where-is-my-Train autocomplete)."""
    q = request.args.get('q', '').strip()
    if len(q) < 2:
        return jsonify({'trains': [], 'query': q}), 200

    cache_key = f'trains-search:{q.lower()}'
    cached = _cache_get(cache_key)
    if cached is not None:
        return jsonify(cached), 200

    try:
        from ntes import NTESClient
        raw = NTESClient().search(q)
    except Exception as exc:
        return jsonify({'error': str(exc), 'trains': []}), 502

    items = []
    if isinstance(raw, dict):
        items = raw.get('Trains') or raw.get('trains') or raw.get('TrainList') or []
    elif isinstance(raw, list):
        items = raw

    results = []
    for item in items[:20]:
        if not isinstance(item, dict):
            continue
        tno = str(item.get('TrainNo') or item.get('trainNo') or item.get('TN') or '').strip()
        if not tno:
            continue
        results.append({
            'trainNo': tno,
            'name': str(item.get('TrainName') or item.get('trainName') or item.get('TNM') or '—').strip(),
            'source': str(item.get('Source') or item.get('SRC') or '—').strip(),
            'destination': str(item.get('Destination') or item.get('DSTN') or '—').strip(),
            'type': str(item.get('TrainType') or item.get('Type') or '').strip(),
        })

    payload = {'trains': results, 'count': len(results), 'query': q}
    _cache_set(cache_key, payload)
    return jsonify(payload), 200


@route_bp.route('/trains/track', methods=['GET'])
def track_live_train():
    """Track one train by number and place it at last reported station (1-min live TTL)."""
    train_no = request.args.get('number', '').strip()
    date_str = request.args.get('date', '').strip() or None
    if not train_no or not train_no.isdigit() or len(train_no) not in (4, 5):
        return jsonify({'error': 'number query required (4–5 digit train number)'}), 400

    cache_key = f'train-track:{train_no}:{date_str or "today"}'
    cached = _api_cache.get(cache_key)
    if cached and time.time() - cached['ts'] < 50:
        return jsonify(cached['data']), 200

    payload, error = _track_train(train_no, date_str)
    if error:
        return jsonify({'error': error}), 502

    _api_cache[cache_key] = {'ts': time.time(), 'data': payload}
    return jsonify(payload), 200


_tile_session = requests.Session()
_ALLOWED_GOOGLE_LYRS = {'m', 'y', 's', 'h', 'p'}


@route_bp.route('/tiles/google/<lyrs>/<int:z>/<int:x>/<int:y>', methods=['GET'])
def proxy_google_tile(lyrs, z, x, y):
    """Proxy Google Map / Hybrid tiles with CORS headers for MapLibre WebGL."""
    if lyrs not in _ALLOWED_GOOGLE_LYRS or z < 0 or z > 21:
        return jsonify({'error': 'Invalid tile request'}), 400

    sub = f'mt{(x + y) % 4}'
    candidates = [f'https://{sub}.google.com/vt/lyrs={lyrs}&x={x}&y={y}&z={z}']
    if lyrs == 'm':
        candidates.append(f'https://basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}.png')

    for tile_url in candidates:
        try:
            upstream = _tile_session.get(
                tile_url,
                headers={'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'},
                timeout=8,
            )
            if upstream.status_code != 200 or not upstream.content:
                continue

            resp = Response(
                upstream.content,
                status=200,
                mimetype=upstream.headers.get('Content-Type', 'image/png'),
            )
            resp.headers['Access-Control-Allow-Origin'] = '*'
            resp.headers['Cache-Control'] = 'public, max-age=86400'
            return resp
        except requests.RequestException:
            continue

    return Response(status=502)
