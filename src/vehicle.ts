import TeslaFleetApi from "./teslafleetapi.js";
import { ClimateMode, ClimateModes, CommandResponse, FleetTelemetryConfig, Level, Seat, Seats, Trunk, VehicleDataEndpoint } from "./types/commands.js";
import { OptionsResponse, ResponseEnvelope } from "./types/responses.js";
import { Models, VehicleResponse, WakeUpOptions } from "./types/vehicle.js";
import { AutoSeat, DEFAULT_LOCALE, NavigationOrder } from "./const.js";
import { trip_order } from "./navigationorder.js";
import { VehicleOffline } from "./exceptions.js";
import { VehicleDataResponse } from "./types/vehicle_data.js";
import VehicleSpecific from "./vehiclespecific.js";
import VehicleSigned from "./vehiclesigned.js";

const WAKE_TIMEOUT_MS = 60_000;
const WAKE_POLL_MS = 5_000;

/** The Fleet API numbers these from 1, with 0 as unknown. The vehicle numbers them from 0. */
const REST_TRIP_ORDERS = {
    [NavigationOrder.REPLACE]: 1,
    [NavigationOrder.PREPEND]: 2,
    [NavigationOrder.APPEND]: 3,
} as const;

export default class Vehicle {
    /** Class `createFleet` instantiates; a subclass overrides it to supply its own vehicle type. */
    static Fleet: new (parent: Vehicle, vin: string) => VehicleSpecific = VehicleSpecific;
    /** Class `createSigned` instantiates; a subclass overrides it to supply its own signed vehicle type. */
    static Signed: new (parent: Vehicle, vin: string, private_key?: Buffer | false, public_key?: Buffer) => VehicleSigned = VehicleSigned;

    parent: TeslaFleetApi;
    // A native private field, so a structured log of this object cannot reach it.
    #privateKey?: Buffer;
    /** Every vehicle created by this factory, keyed by VIN; the latest `create*` call for a VIN wins. */
    byVin: Map<string, VehicleSpecific> = new Map();

    constructor(parent: TeslaFleetApi) {
        this.parent = parent;
    }

    /** Fallback private key for `createSigned()` when a call site doesn't pass one explicitly. */
    get private_key(): Buffer | undefined {
        return this.#privateKey;
    }

    set private_key(key: Buffer | undefined) {
        this.#privateKey = key;
    }

    /**
     * Creates a Fleet API vehicle that sends plaintext REST commands.
     * @param vin
     * @returns
     */
    createFleet(vin: string): VehicleSpecific {
        const vehicle = new (this.constructor as typeof Vehicle).Fleet(this, vin);
        this.byVin.set(vin, vehicle);
        return vehicle;
    }

    /**
     * Creates a Fleet API vehicle that signs commands with the Tesla Vehicle
     * Command Protocol and dispatches them through the `/signed_command`
     * endpoint, instead of the plaintext REST commands.
     * @param vin
     * @param private_key Raw 32-byte P-256 private key scalar. Falls back to `this.private_key`, then the client's `private_key`. `false` disables signing.
     * @param public_key Uncompressed P-256 public key point. Derived from `private_key` if omitted.
     */
    createSigned(vin: string, private_key?: Buffer | false, public_key?: Buffer): VehicleSigned {
        const vehicle = new (this.constructor as typeof Vehicle).Signed(this, vin, private_key, public_key);
        this.byVin.set(vin, vehicle);
        return vehicle;
    }

    /** Legacy name for `createFleet`. */
    specific(vin: string): VehicleSpecific {
        return this.createFleet(vin);
    }

    /** Legacy name for `createSigned`. */
    specificSigned(vin: string, private_key?: Buffer | false, public_key?: Buffer): VehicleSigned {
        return this.createSigned(vin, private_key, public_key);
    }

    /**
     * Return the vehicle model name
     * @param vin
     * @returns
     */
    model(vin: string): string {
        return Models?.[vin[3]] || "Unknown";
    }

    /**
     * Return if the vehicle was build before 2021 and cannot sleep without a break
     * @param vin
     * @returns
     */
    pre2021(vin: string): boolean {
        return (vin[3] === "S" || vin[3] === "X") && vin[9] < "L";
    }

    // Vehicle Commands

    /**
     * Controls the front (which_trunk: "front") or rear (which_trunk: "rear") trunk.
     * @param vehicle_tag VIN or id field of a vehicle
     * @param which_trunk "front" or "rear"
     */
    async actuate_trunk(vehicle_tag: string | number, which_trunk: Trunk): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/actuate_trunk`, null, { which_trunk });
    }

    /**
     * Adjusts vehicle media playback volume.
     * @param vehicle_tag VIN or id field of a vehicle
     * @param volume A floating point number from 0.0 to 11.0.
     */
    async adjust_volume(vehicle_tag: string | number, volume: number): Promise<CommandResponse> {
        if (volume < 0 || volume > 11) {
            throw new Error("Volume must a number from 0.0 to 11.0");
        }
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/adjust_volume`, null, { volume });
    }

    /**
     * Starts climate preconditioning.
     * @param vehicle_tag VIN or id field of a vehicle
     */
    async auto_conditioning_start(vehicle_tag: string | number): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/auto_conditioning_start`);
    }

    /**
     * Stops climate preconditioning.
     * @param vehicle_tag VIN or id field of a vehicle
     */
    async auto_conditioning_stop(vehicle_tag: string | number): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/auto_conditioning_stop`);
    }

    /**
     * Cancels the countdown to install the vehicle software update.
     * @param vehicle_tag VIN or id field of a vehicle
     */
    async cancel_software_update(vehicle_tag: string | number): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/cancel_software_update`);
    }

    /**
     * Charges in max range mode -- we recommend limiting the use of this mode to long trips.
     * @param vehicle_tag VIN or id field of a vehicle
     */
    async charge_max_range(vehicle_tag: string | number): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/charge_max_range`);
    }

    /**
     * Closes the charge port door.
     * @param vehicle_tag VIN or id field of a vehicle
     */
    async charge_port_door_close(vehicle_tag: string | number): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/charge_port_door_close`);
    }

    /**
     * Opens the charge port door.
     * @param vehicle_tag VIN or id field of a vehicle
     */
    async charge_port_door_open(vehicle_tag: string | number): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/charge_port_door_open`);
    }

    /**
     * Charges in Standard mode.
     * @param vehicle_tag VIN or id field of a vehicle
     */
    async charge_standard(vehicle_tag: string | number): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/charge_standard`);
    }

    /**
     * Starts charging the vehicle.
     * @param vehicle_tag VIN or id field of a vehicle
     */
    async charge_start(vehicle_tag: string | number): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/charge_start`);
    }

    /**
     * Stops charging the vehicle.
     * @param vehicle_tag VIN or id field of a vehicle
     */
    async charge_stop(vehicle_tag: string | number): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/charge_stop`);
    }

    /**
     * Deactivates PIN to Drive and resets the associated PIN for vehicles running firmware versions 2023.44+. This command is only accessible to fleet managers or owners.
     * @param vehicle_tag VIN or id field of a vehicle
     * @param pin Optional four-digit PIN
     */
    async clear_pin_to_drive_admin(vehicle_tag: string | number, pin?: string | number): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/clear_pin_to_drive_admin`, null, { pin: pin == null ? undefined : String(pin) });
    }

    /**
     * Locks the vehicle.
     * @param vehicle_tag VIN or id field of a vehicle
     */
    async door_lock(vehicle_tag: string | number): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/door_lock`);
    }

    /**
     * Unlocks the vehicle.
     * @param vehicle_tag VIN or id field of a vehicle
     */
    async door_unlock(vehicle_tag: string | number): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/door_unlock`);
    }

    /**
     * Erases user's data from the user interface. Requires the vehicle to be in park.
     * @param vehicle_tag VIN or id field of a vehicle
     */
    async erase_user_data(vehicle_tag: string | number): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/erase_user_data`);
    }

    /**
     * Briefly flashes the vehicle headlights. Requires the vehicle to be in park.
     * @param vehicle_tag VIN or id field of a vehicle
     */
    async flash_lights(vehicle_tag: string | number): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/flash_lights`);
    }

    /**
     * Restricts certain vehicle UI functionality from guest users
     * @param vehicle_tag VIN or id field of a vehicle
     * @param enable `true` or `false`
     */
    async guest_mode(vehicle_tag: string | number, enable: boolean): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/guest_mode`, null, { enable });
    }

    /**
     * Honks the vehicle horn. Requires the vehicle to be in park.
     * @param vehicle_tag VIN or id field of a vehicle
     */
    async honk_horn(vehicle_tag: string | number): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/honk_horn`);
    }

    /**
     * Advances media player to next favorite track.
     * @param vehicle_tag VIN or id field of a vehicle
     */
    async media_next_fav(vehicle_tag: string | number): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/media_next_fav`);
    }

    /**
     * Advances media player to next track.
     * @param vehicle_tag VIN or id field of a vehicle
     */
    async media_next_track(vehicle_tag: string | number): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/media_next_track`);
    }

    /**
     * Advances media player to previous favorite track.
     * @param vehicle_tag VIN or id field of a vehicle
     */
    async media_prev_fav(vehicle_tag: string | number): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/media_prev_fav`);
    }

    /**
     * Advances media player to previous track.
     * @param vehicle_tag VIN or id field of a vehicle
     */
    async media_prev_track(vehicle_tag: string | number): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/media_prev_track`);
    }

    /**
     * Toggles current play/pause state.
     * @param vehicle_tag VIN or id field of a vehicle
     */
    async media_toggle_playback(vehicle_tag: string | number): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/media_toggle_playback`);
    }

    /**
     * Turns the volume down by one.
     * @param vehicle_tag VIN or id field of a vehicle
     */
    async media_volume_down(vehicle_tag: string | number): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/media_volume_down`);
    }

    /**
     * Start navigation to given coordinates.
     * @param vehicle_tag VIN or id field of a vehicle
     * @param lat Latitude
     * @param lon Longitude
     * @param order Where the destination goes in the current trip. Defaults to `NavigationOrder.REPLACE`.
     * @throws RangeError for anything but a `NavigationOrder`, before anything is sent.
     */
    async navigation_gps_request(vehicle_tag: string | number, lat: number, lon: number, order: NavigationOrder = NavigationOrder.REPLACE): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/navigation_gps_request`, null, { lat, lon, order: trip_order(REST_TRIP_ORDERS, order) });
    }

    /**
     * Sends a location to the in-vehicle navigation system.
     * @param vehicle_tag VIN or id field of a vehicle
     * @param value Destination text
     * @param type "share_ext_content_raw"
     * @param locale ISO locale such as "en-US". Defaults to `DEFAULT_LOCALE`.
     * @param timestamp_ms Defaults to now
     */
    async navigation_request(
        vehicle_tag: string | number,
        value: string,
        type: string = "share_ext_content_raw",
        locale?: string | null,
        timestamp_ms?: number | null,
    ): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/navigation_request`, null, {
            value: {
                "android.intent.extra.TEXT": value,
            },
            type,
            locale: locale || DEFAULT_LOCALE,
            timestamp_ms: timestamp_ms || Date.now(),
        });
    }

    /**
     * Start navigation to a supercharger.
     * @param vehicle_tag VIN or id field of a vehicle
     * @param id Supercharger ID
     * @param order Where the destination goes in the current trip. Defaults to `NavigationOrder.REPLACE`.
     * @throws RangeError for anything but a `NavigationOrder`, before anything is sent.
     */
    async navigation_sc_request(vehicle_tag: string | number, id: number, order: NavigationOrder = NavigationOrder.REPLACE): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/navigation_sc_request`, null, { id, order: trip_order(REST_TRIP_ORDERS, order) });
    }

    /**
     * Sets automatic seat heating and cooling.
     * @param vehicle_tag VIN or id field of a vehicle
     * @param auto_seat_position `AutoSeat` position (1-indexed: front left is 1, front right is 2)
     * @param auto_climate_on `true` or `false`
     */
    async remote_auto_seat_climate_request(
        vehicle_tag: string | number,
        auto_seat_position: keyof typeof AutoSeat | number,
        auto_climate_on: boolean
    ): Promise<CommandResponse> {
        if (typeof auto_seat_position === "string") {
            auto_seat_position = AutoSeat[auto_seat_position];
        }
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/remote_auto_seat_climate_request`, null, {
            auto_seat_position,
            auto_climate_on,
        });
    }

    /**
     * Sets automatic steering wheel heating on/off.
     * @param vehicle_tag VIN or id field of a vehicle
     * @param on `true` or `false`
     */
    async remote_auto_steering_wheel_heat_climate_request(vehicle_tag: string | number, on: boolean): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/remote_auto_steering_wheel_heat_climate_request`, null, { on });
    }

    /**
     * Plays a sound through the vehicle external speaker.
     * @param vehicle_tag VIN or id field of a vehicle
     * @param sound Fart is `0`, Locate ping is `2000`
     */
    async remote_boombox(vehicle_tag: string | number, sound: number = 0): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/remote_boombox`, null, { sound });
    }

    /**
     * Sets seat cooling.
     * @param vehicle_tag VIN or id field of a vehicle
     * @param seat_position Seat position
     * @param seat_cooler_level Cooling level
     */
    async remote_seat_cooler_request(vehicle_tag: string | number, seat_position: keyof typeof AutoSeat | number, seat_cooler_level: Level): Promise<CommandResponse> {
        if (typeof seat_position === "string") {
            seat_position = AutoSeat[seat_position];
        }
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/remote_seat_cooler_request`, null, {
            seat_position,
            seat_cooler_level,
        });
    }

    /**
     * Sets seat heating.
     * @param vehicle_tag VIN or id field of a vehicle
     * @param seat_position Seat position
     * @param seat_heater_level Heating level
     */
    async remote_seat_heater_request(vehicle_tag: string | number, seat_position: Seat | number, seat_heater_level: Level): Promise<CommandResponse> {
        if (typeof seat_position === "string") {
            seat_position = Seats[seat_position];
        }
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/remote_seat_heater_request`, null, {
            heater: seat_position,
            level: seat_heater_level,
        });
    }

    /**
     * Starts the vehicle remotely. Requires keyless driving to be enabled.
     * @param vehicle_tag VIN or id field of a vehicle
     */
    async remote_start_drive(vehicle_tag: string | number): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/remote_start_drive`);
    }

    /**
     * Sets steering wheel heat level.
     * @param vehicle_tag VIN or id field of a vehicle
     * @param level Heating level
     */
    async remote_steering_wheel_heat_level_request(vehicle_tag: string | number, level: Level): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/remote_steering_wheel_heat_level_request`, null, { level });
    }

    /**
     * Sets steering wheel heating on/off. For vehicles that do not support auto steering wheel heat.
     * @param vehicle_tag VIN or id field of a vehicle
     * @param on `true` or `false`
     */
    async remote_steering_wheel_heater_request(vehicle_tag: string | number, on: boolean): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/remote_steering_wheel_heater_request`, null, { on });
    }

    /**
     * Removes PIN to Drive. Requires the car to be in Pin to Drive mode and not in Valet mode. Note that this only works if PIN to Drive is not active. This command also requires the Tesla Vehicle Command Protocol - for more information, please see refer to the documentation here.
     * @param vehicle_tag VIN or id field of a vehicle
     */
    async reset_pin_to_drive_pin(vehicle_tag: string | number): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/reset_pin_to_drive_pin`);
    }

    /**
     * Removes PIN for Valet Mode.
     * @param vehicle_tag VIN or id field of a vehicle
     */
    async reset_valet_pin(vehicle_tag: string | number): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/reset_valet_pin`);
    }

    /**
     * Schedules a vehicle software update (over the air "OTA") to be installed in the future.
     * @param vehicle_tag VIN or id field of a vehicle
     * @param offset_sec Offset in seconds
     */
    async schedule_software_update(vehicle_tag: string | number, offset_sec: number): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/schedule_software_update`, null, { offset_sec });
    }

    /**
     * Turns Bioweapon Defense Mode on and off.
     * @param vehicle_tag VIN or id field of a vehicle
     * @param on `true` or `false`
     * @param manual_override `true` or `false`
     */
    async set_bioweapon_mode(vehicle_tag: string | number, on: boolean, manual_override: boolean): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/set_bioweapon_mode`, null, { on, manual_override });
    }

    /**
     * Sets the vehicle overheat protection.
     * @param vehicle_tag VIN or id field of a vehicle
     * @param on `true` or `false`
     * @param fan_only `true` or `false`
     */
    async set_cabin_overheat_protection(vehicle_tag: string | number, on: boolean, fan_only: boolean): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/set_cabin_overheat_protection`, null, { on, fan_only });
    }

    /**
     * Sets the vehicle's charge limit to a custom percentage.
     * @param vehicle_tag VIN or id field of a vehicle
     * @param percent Charge limit percentage typically between 50-100
     */
    async set_charge_limit(vehicle_tag: string | number, percent: number): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/set_charge_limit`, null, { percent });
    }

    /**
     * Sets the charge limit to the standard setting.
     * @param vehicle_tag VIN or id field of a vehicle
     * @param percent Current limit in Amps typically between 5-32
     */
    async set_charging_amps(vehicle_tag: string | number, charging_amps: number): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/set_charging_amps`, null, { charging_amps });
    }

    /**
     * Enables climate keeper mode.
     * @param vehicle_tag VIN or id field of a vehicle
     * @param climate_keeper_mode `0` is Off, `1` is Keep, `2` is Dog, `3` is Camp
     */
    async set_climate_keeper_mode(vehicle_tag: string | number, climate_keeper_mode: number | ClimateMode): Promise<CommandResponse> {
        if (typeof climate_keeper_mode === "string") {
            climate_keeper_mode = ClimateModes[climate_keeper_mode];
        }
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/set_climate_keeper_mode`, null, { climate_keeper_mode });
    }

    /**
     * Adjusts the Cabin Overheat Protection temperature (COP).
     * @param vehicle_tag VIN or id field of a vehicle
     * @param cop_temp Integer representing Low (0/30C/90F), Medium (1/35C/95F), or High (2/40C/100F)
     */
    async set_cop_temp(vehicle_tag: string | number, cop_temp: 0 | 1 | 2 | 30 | 35 | 40 | 90 | 95 | 100): Promise<CommandResponse> {
        if (cop_temp >= 90) {
            cop_temp = (cop_temp - 90) / 5;
        } else if (cop_temp >= 30) {
            cop_temp = (cop_temp - 30) / 5;
        }

        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/set_cop_temp`, null, { cop_temp });
    }

    /**
     * Sets a four-digit passcode for PIN to Drive. This PIN must then be entered before the vehicle can be driven.
     * @param vehicle_tag VIN or id field of a vehicle
     * @param on `true` or `false`
     * @param password Four-digit passcode
     */
    async set_pin_to_drive(vehicle_tag: string | number, on: boolean, password: string | number): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/set_pin_to_drive`, null, { on, password: String(password) });
    }

    /**
     * Sets an override for preconditioning — it should default to empty if no override is used.
     * Also known as "Defrost Mode"
     * @param vehicle_tag VIN or id field of a vehicle
     * @param on `true` or `false`
     * @param manual_override `true` or `false`
     */
    async set_preconditioning_max(vehicle_tag: string | number, on: boolean, manual_override: boolean): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/set_preconditioning_max`, null, { on, manual_override });
    }

    /**
     * Sets a time at which charging should be completed. The time parameter is minutes after midnight (e.g: time=120 schedules charging for 2:00am vehicle local time).
     * @param vehicle_tag VIN or id field of a vehicle
     * @param enable `true` or `false`
     * @param time Minutes after midnight
     */
    async set_scheduled_charging(vehicle_tag: string | number, enable: boolean, time: number): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/set_scheduled_charging`, null, { enable, time });
    }

    /**
     * Sets a time at which departure should be completed. The time parameter is minutes after midnight (e.g: time=120 schedules departure for 2:00am vehicle local time).
     * @param vehicle_tag VIN or id field of a vehicle
     * @param enable `true` or `false`
     * @param preconditioning_enabled `true` or `false`
     * @param preconditioning_weekdays_only `true` or `false`
     * @param departure_time Minutes after midnight
     * @param off_peak_charging_enabled `true` or `false`
     * @param off_peak_charging_weekdays_only `true` or `false`
     * @param end_off_peak_time Minutes after midnight
     */
    async set_scheduled_departure(
        vehicle_tag: string | number,
        enable: boolean = true,
        preconditioning_enabled: boolean = false,
        preconditioning_weekdays_only: boolean = false,
        departure_time: number = 0,
        off_peak_charging_enabled: boolean = false,
        off_peak_charging_weekdays_only: boolean = false,
        end_off_peak_time: number = 0
    ): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/set_scheduled_departure`, null, {
            enable,
            preconditioning_enabled,
            preconditioning_weekdays_only,
            departure_time,
            off_peak_charging_enabled,
            off_peak_charging_weekdays_only,
            end_off_peak_time,
        });
    }

    /**
     * Enables and disables Sentry Mode. Sentry Mode allows customers to watch the vehicle cameras live from the mobile app, as well as record sentry events.
     * @param vehicle_tag VIN or id field of a vehicle
     * @param on `true` or `false`
     */
    async set_sentry_mode(vehicle_tag: string | number, on: boolean): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/set_sentry_mode`, null, { on });
    }

    /**
     * Sets the driver and/or passenger-side cabin temperature (and other zones if sync is enabled).
     * @param vehicle_tag VIN or id field of a vehicle
     * @param driver_temp Driver temperature
     * @param passenger_temp Passenger temperature
     */
    async set_temps(vehicle_tag: string | number, driver_temp: number, passenger_temp: number): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/set_temps`, null, { driver_temp, passenger_temp });
    }

    /**
     * Turns on Valet Mode and sets a four-digit passcode that must then be entered to disable Valet Mode.
     * @param vehicle_tag VIN or id field of a vehicle
     * @param on `true` or `false`
     * @param password Four-digit passcode
     */
    async set_valet_mode(vehicle_tag: string | number, on: boolean, password?: string | number): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/set_valet_mode`, null, { on, password: password == null ? undefined : String(password) });
    }

    /**
     * Changes the name of a vehicle. This command also requires the Tesla Vehicle Command Protocol - for more information, please see refer to the documentation here.
     * @param vehicle_tag VIN or id field of a vehicle
     * @param vehicle_name New name
     */
    async set_vehicle_name(vehicle_tag: string | number, vehicle_name: string): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/set_vehicle_name`, null, { vehicle_name });
    }

    /**
     * Activates Speed Limit Mode with a four-digit PIN.
     * @param vehicle_tag VIN or id field of a vehicle
     * @param pin Four-digit PIN
     */
    async speed_limit_activate(vehicle_tag: string | number, pin: string | number): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/speed_limit_activate`, null, { pin: String(pin) });
    }

    /**
     * Deactivates Speed Limit Mode and resets the associated PIN.
     * @param vehicle_tag VIN or id field of a vehicle
     * @param pin Four-digit PIN
     */
    async speed_limit_clear_pin(vehicle_tag: string | number, pin: string | number): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/speed_limit_clear_pin`, null, { pin: String(pin) });
    }

    /**
     * Deactivates Speed Limit Mode and resets the associated PIN for vehicles running firmware versions 2023.38+. This command is only accessible to fleet managers or owners.
     * @param vehicle_tag VIN or id field of a vehicle
     */
    async speed_limit_clear_pin_admin(vehicle_tag: string | number): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/speed_limit_clear_pin_admin`);
    }

    /**
     * Deactivates Speed Limit Mode.
     * @param vehicle_tag VIN or id field of a vehicle
     * @param pin Four-digit PIN
     */
    async speed_limit_deactivate(vehicle_tag: string | number, pin: string | number): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/speed_limit_deactivate`, null, { pin: String(pin) });
    }

    /**
     * Sets the maximum speed allowed when Speed Limit Mode is active.
     * @param vehicle_tag VIN or id field of a vehicle
     * @param limit_mph Maximum speed in MPH
     */
    async speed_limit_set_limit(vehicle_tag: string | number, limit_mph: number): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/speed_limit_set_limit`, null, { limit_mph });
    }

    /**
     * Controls the panoramic sunroof on the Model S.
     * @param vehicle_tag VIN or id field of a vehicle
     * @param state "stop", "close" or "vent"
     */
    async sun_roof_control(vehicle_tag: string | number, state: "stop" | "close" | "vent"): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/sun_roof_control`, null, { state });
    }

    /**
     * Records a drive note. The note parameter is truncated to 80 characters in length.
     * @param vehicle_tag VIN or id field of a vehicle
     * @param note Drive note
     */
    async take_drivenote(vehicle_tag: string | number, note: string): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/take_drivenote`, null, { note });
    }

    /**
     * Turns on HomeLink (used to open and close garage doors).
     * @param vehicle_tag VIN or id field of a vehicle
     * @param token
     * @param lat Latitude
     * @param lon Longitude
     */
    async trigger_homelink(vehicle_tag: string | number, token?: string, lat?: number, lon?: number): Promise<CommandResponse> {
        const location = lat != null && lon != null ? { lat, lon } : {};
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/trigger_homelink`, null, { token: token || undefined, ...location });
    }

    /**
     * Upcoming calendar entries stored on the vehicle.
     * @param vehicle_tag VIN or id field of a vehicle
     * @param calendar_data Calendar data
     */
    async upcoming_calendar_entries(vehicle_tag: string | number, calendar_data: string): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/upcoming_calendar_entries`, null, { calendar_data });
    }

    /**
     * Control the windows of a parked vehicle. Supported commands: vent and close. When closing, specify lat and lon of user to ensure they are within range of vehicle (unless this is an M3 platform vehicle).
     * @param vehicle_tag VIN or id field of a vehicle
     * @param command "vent" or "close"
     * @param lat Latitude
     * @param lon Longitude
     */
    async window_control(vehicle_tag: string | number, command: "vent" | "close", lat?: number, lon?: number): Promise<CommandResponse> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/command/window_control`, null, { command, lat, lon });
    }

    // Vehicle Endpoints

    /**
     * Returns all allowed drivers for a vehicle. This endpoint is only available for the vehicle owner.
     * @param vehicle_tag VIN or id field of a vehicle
     */
    async drivers(vehicle_tag: string | number): Promise<ResponseEnvelope<Record<string, any>[]>> {
        return this.parent._request("GET", `api/1/vehicles/${vehicle_tag}/drivers`);
    }

    /**
     * Removes driver access from a vehicle. Share users can only remove their own access. Owners can remove share access or their own.
     * @param vehicle_tag VIN or id field of a vehicle
     * @param share_user_id
     */
    async drivers_remove(vehicle_tag: string | number, share_user_id?: string | number): Promise<Record<string, any>> {
        return this.parent._request("DELETE", `api/1/vehicles/${vehicle_tag}/drivers`, { share_user_id });
    }

    /**
     * Returns eligible vehicle subscriptions.
     * @param vin Vehicle Identification Number
     */
    async eligible_subscriptions(vin: string): Promise<Record<string, any>> {
        return this.parent._request("GET", "api/1/dx/vehicles/subscriptions/eligibility", { vin });
    }

    /**
     * Returns eligibile vehicle upgrades.
     * @param vin Vehicle Identification Number
     */
    async eligible_upgrades(vin: string): Promise<Record<string, any>> {
        return this.parent._request("GET", "api/1/dx/vehicles/upgrades/eligibility", { vin });
    }

    /**
     * Checks whether vehicles can accept Tesla commands protocol for the partner's public key
     * @param vins list of Vehicle Identification Number
     * @returns
     */
    async fleet_status(vins: Array<string>): Promise<Record<string, any>> {
        return this.parent._request("POST", "api/1/vehicles/fleet_status", null, { vins });
    }

    /**
     * Configures vehicles to connect to self-hosted fleet-telemetry server. This endpoint has concurrency 1 (status 429 will be returned if many calls are made at the same time). Multiple vehicles can be configured with a single call.
     * @param config A dictionary description the fleet telemetry configuration
     * @returns
     */
    async fleet_telemetry_config_create(config: FleetTelemetryConfig): Promise<Record<string, any>> {
        return this.parent._request("POST", "api/1/vehicles/fleet_telemetry_config", null, config);
    }

    /**
     * Disconnects vehicles to stream telemetry data to self hosted fleet-telemetry server.
     * @param vehicle_tag VIN or id field of a vehicle
     * @returns
     */
    async fleet_telemetry_config_delete(vehicle_tag: string | number): Promise<Record<string, any>> {
        return this.parent._request("DELETE", `api/1/vehicles/${vehicle_tag}/fleet_telemetry_config`);
    }

    /**
     * Fetches a vehicle's fleet telemetry config. synced set to true means the vehicle has adopted the target config. synced set to false means the vehicle will attempt to adopt the target config when it next establishes a backend connection.
     * @param vehicle_tag VIN or id field of a vehicle
     * @returns
     */
    async fleet_telemetry_config_get(vehicle_tag: string | number): Promise<Record<string, any>> {
        return this.parent._request("GET", `api/1/vehicles/${vehicle_tag}/fleet_telemetry_config`);
    }

    /**
     * Returns vehicles belonging to the account.
     * @param page Page number
     * @param per_page Number of items per page
     */
    async list(page?: number, per_page?: number): Promise<Record<string, any>> {
        return this.parent._request("GET", "api/1/vehicles", { page, per_page });
    }

    /**
     * Returns whether or not mobile access is enabled for the vehicle.
     * @param vehicle_tag VIN or id field of a vehicle
     */
    async mobile_enabled(vehicle_tag: string | number): Promise<Record<string, any>> {
        return this.parent._request("GET", `api/1/vehicles/${vehicle_tag}/mobile_enabled`);
    }

    /**
     * Returns the charging sites near the current location of the vehicle.
     * @param vehicle_tag VIN or id field of a vehicle
     * @param count
     * @param radius
     * @param detail
     */
    async nearby_charging_sites(vehicle_tag: string | number, count?: number, radius?: number, detail?: boolean): Promise<Record<string, any>> {
        return this.parent._request("GET", `api/1/vehicles/${vehicle_tag}/nearby_charging_sites`, { count, radius, detail });
    }

    /**
     * Returns vehicle option details.
     * @param vin Vehicle Identification Number
     */
    async options(vin: string): Promise<OptionsResponse> {
        return this.parent._request("GET", "api/1/dx/vehicles/options", { vin }).then(({ codes }) => codes);
    }

    /**
     * List of recent alerts
     * @param vehicle_tag VIN or id field of a vehicle
     */
    async recent_alerts(vehicle_tag: string | number): Promise<Record<string, any>> {
        return this.parent._request("GET", `api/1/vehicles/${vehicle_tag}/recent_alerts`);
    }

    /**
     * Returns firmware release notes.
     * @param vehicle_tag VIN or id field of a vehicle
     * @param staged
     * @param language
     */

    async release_notes(vehicle_tag: string | number, staged?: boolean, language?: string): Promise<Record<string, any>> {
        return this.parent._request("GET", `api/1/vehicles/${vehicle_tag}/release_notes`, { staged, language });
    }

    /**
     * Returns service data.
     * @param vehicle_tag VIN or id field of a vehicle
     */
    async service_data(vehicle_tag: string | number): Promise<Record<string, any>> {
        return this.parent._request("GET", `api/1/vehicles/${vehicle_tag}/service_data`);
    }

    /**
     * Returns the share invites for a vehicle.
     * @param vehicle_tag VIN or id field of a vehicle
     */
    async share_invites(vehicle_tag: string | number): Promise<Record<string, any>> {
        return this.parent._request("GET", `api/1/vehicles/${vehicle_tag}/invitations`);
    }

    /**
     * Creates a share invite for a vehicle.
     * @param vehicle_tag VIN or id field of a vehicle
     */
    async share_invites_create(vehicle_tag: string | number): Promise<Record<string, any>> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/invitations`);
    }

    /**
     * Redeems a share invite.
     * @param code
     */
    async share_invites_redeem(code: string): Promise<Record<string, any>> {
        return this.parent._request("POST", "api/1/invitations/redeem", null, { code });
    }

    /**
     * Revokes a share invite.
     * @param vehicle_tag VIN or id field of a vehicle
     * @param id
     */
    async share_invites_revoke(vehicle_tag: string | number, id: string): Promise<Record<string, any>> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/invitations/${id}/revoke`);
    }

    /**
     * Signed Commands is a generic endpoint replacing legacy commands.
     * @param vehicle_tag VIN or id field of a vehicle
     * @param routable_message
     */
    async signed_command(vehicle_tag: string | number, routable_message: string): Promise<Record<string, any>> {
        return this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/signed_command`, null, { routable_message });
    }

    /**
     * Returns information about a vehicle.
     * @param vehicle_tag VIN or id field of a vehicle
     */
    async vehicle(vehicle_tag: string | number): Promise<ResponseEnvelope<VehicleResponse>> {
        return this.parent._request("GET", `api/1/vehicles/${vehicle_tag}`);
    }

    /**
     * Makes a live call to the vehicle. This may return cached data if the vehicle is offline. For vehicles running firmware versions 2023.38+, location_data is required to fetch vehicle location. This will result in a location sharing icon to show on the vehicle UI.
     * @param vehicle_tag VIN or id field of a vehicle
     * @param endpoints
     */
    async vehicle_data(vehicle_tag: string | number, endpoints?: VehicleDataEndpoint[] | string): Promise<ResponseEnvelope<VehicleDataResponse>> {
        if (typeof endpoints === "object") endpoints = endpoints.join(";");
        return this.parent._request("GET", `api/1/vehicles/${vehicle_tag}/vehicle_data`, { endpoints });
    }

    /**
     * Wakes the vehicle from sleep, which is a state to minimize idle energy consumption.
     * @param vehicle_tag VIN or id field of a vehicle
     * @param options.wait Poll `vehicle()` until the vehicle reports `online`, raising `VehicleOffline` at the deadline
     * @param options.timeoutMs Deadline for `wait`, in milliseconds (default 60000)
     */
    async wake_up(vehicle_tag: string | number, { wait = false, timeoutMs = WAKE_TIMEOUT_MS }: WakeUpOptions = {}): Promise<ResponseEnvelope<VehicleResponse>> {
        const deadline = Date.now() + timeoutMs;
        let result: ResponseEnvelope<VehicleResponse> = await this.parent._request("POST", `api/1/vehicles/${vehicle_tag}/wake_up`);
        if (!wait) return result;
        while (result.response?.state !== "online") {
            const remaining = deadline - Date.now();
            if (remaining <= 0) throw new VehicleOffline(result);
            await new Promise((resolve) => setTimeout(resolve, Math.min(WAKE_POLL_MS, remaining)));
            result = await this.vehicle(vehicle_tag);
        }
        return result;
    }

    /**
     * Returns warranty details.
     * @param vin
     */
    async warranty_details(vin: string): Promise<Record<string, any>> {
        return this.parent._request("GET", "api/1/dx/warranty/details", { vin });
    }
}
