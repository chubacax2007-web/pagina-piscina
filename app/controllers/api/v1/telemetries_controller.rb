require 'json'
require 'csv'
require 'bcrypt'
require 'securerandom'

module Api
  module V1
    class TelemetriesController < ApplicationController
      skip_before_action :verify_authenticity_token

      DB_FILE = Rails.root.join('db', 'users_db.json')
      APP_STORE_KEY = "swiitroom_users_and_routines"

      @@active_pool_session = {
        "active" => false, "athlete" => nil, "style" => nil,
        "distance" => nil, "pool_length_m" => 25, "coach" => nil, "routine_title" => nil,
        "start_timestamp" => nil, "last_lap_timestamp" => nil,
        "last_pad_a_timestamp" => nil, "last_pad_b_timestamp" => nil,
        "laps" => 0, "last_lap_split" => 0.0, "live_speed_ms" => 0.0,
        "pad_b_count" => 0, "last_ab_split" => 0.0, "live_ab_speed_ms" => 0.0,
        "reaction_time" => 0.0, "turn_time" => 0.0,
        "pad1_peak_n" => 0.0, "pad1_contact_time" => 0.0,
        "pad2_peak_n" => 0.0, "pad2_contact_time" => 0.0
      }

      @@last_pad_touch = {
        "pad_side" => "PLATAFORMA_1",
        "sensor_triggered" => 0,
        "peak_value" => 0.0,
        "contact_time" => 0.0,
        "timestamp" => "--:--:--",
        "live_seen" => nil,
        "live_force_n" => 0.0,
        "live_weight_kg" => 0.0,
        "live_contact_time" => 0.0
      }

      @@last_pad_2_touch = {
        "pad_side" => "PLATAFORMA_2",
        "sensor_triggered" => 0,
        "peak_value" => 0.0,
        "contact_time" => 0.0,
        "timestamp" => "--:--:--",
        "live_seen" => nil,
        "live_force_n" => 0.0,
        "live_weight_kg" => 0.0,
        "live_contact_time" => 0.0
      }

      @@last_smartwatch_ping = {
        "last_seen" => nil,
        "hand" => "Izquierda (Left)",
        "is_left" => true,
        "battery" => 100,
        "uptime_sec" => 0,
        "elbow_angle" => 0,
        "elbow_min" => 0,
        "elbow_max" => 0,
        "shoulder_angle" => 0,
        "shoulder_min" => 0,
        "shoulder_max" => 0,
        "phase_entry" => 0,
        "phase_pull" => 0,
        "phase_push" => 0,
        "force_n" => 0,
        "force_left" => 0,
        "force_right" => 0,
        "strokes" => 0,
        "stroke_rate" => 0.0
      }

      @@last_sw_saved = nil

      def index
        records = Telemetry.order(id: :desc).limit(150).map do |t|
          local_time = t.created_at.in_time_zone("America/Lima")
          t.as_json.merge(
            "time_ms" => local_time.strftime("%M:%S.%3N"),
            "timestamp_ms" => local_time.strftime("%H:%M:%S.%3N")
          )
        end
        render json: records
      end

      def create
        unless @@active_pool_session["active"]
          render json: {
            status: "ignored",
            message: "Sin entrenamiento activo",
            active_session: false,
            pool_session_active: false
          }, status: :ok
          return
        end

        record_smartwatch_ping!

        # 1) Recepción por lotes (20 Hz = 0.05 s para PAD_ | 10 Hz = 0.1 s para smartwatch)
        if params[:samples].is_a?(Array) && params[:samples].any?
          now = Time.current
          total = params[:samples].size
          is_pad_batch = params[:samples].last[:hand].to_s.start_with?("PAD_")
          step_sec = is_pad_batch ? 0.05 : 0.1

          rows = params[:samples].each_with_index.map do |sample, idx|
            permitted = sample.permit(
              :hand, :is_left, :battery, :battery_voltage, :charging_qi,
              :uptime_sec, :elbow_angle, :elbow_min, :elbow_max,
              :shoulder_angle, :shoulder_min, :shoulder_max,
              :phase_entry, :phase_pull, :phase_push,
              :force_n, :force_left, :force_right,
              :strokes, :stroke_rate
            ).to_h
            sample_time = now - ((total - 1 - idx) * step_sec)
            permitted.merge("created_at" => sample_time, "updated_at" => sample_time)
          end

          Telemetry.insert_all!(rows)

          render json: {
            status: "ok",
            inserted: rows.size,
            active_session: true,
            pool_session_active: true
          }, status: :ok
          return
        end

        attrs = telemetry_params.to_h
        is_pad = attrs["hand"].to_s.start_with?("PAD_")

        # 2) Plataforma de carga (PAD_): guarda y actualiza picos/parciales en vivo
        if is_pad
          telemetry = Telemetry.new(attrs)
          if telemetry.save
            publish_mqtt_async(telemetry)

            contact_sec = telemetry.stroke_rate.to_f > 0 ? telemetry.stroke_rate.to_f : telemetry.uptime_sec.to_f
            force_val = telemetry.force_n.to_f.round(2)
            if attrs["hand"].to_s.include?("PLATAFORMA_2")
              track_active_pad_metrics!(:pad2, force_val, contact_sec)
              register_pad_b_split!(contact_sec)
            else
              track_active_pad_metrics!(:pad1, force_val, contact_sec)
              register_pad_lap!(contact_sec)
            end

            render json: {
              status: "ok",
              active_session: true,
              pool_session_active: true,
              laps: @@active_pool_session["laps"],
              last_lap_split: @@active_pool_session["last_lap_split"],
              live_speed_ms: @@active_pool_session["live_speed_ms"],
              pad_b_count: @@active_pool_session["pad_b_count"],
              last_ab_split: @@active_pool_session["last_ab_split"],
              live_ab_speed_ms: @@active_pool_session["live_ab_speed_ms"]
            }, status: :ok
          else
            render json: { error: telemetry.errors.full_messages }, status: :unprocessable_entity
          end
          return
        end

        # 3) Smartwatch: interpolación en servidor a 10 Hz (10 datos/segundo exactos)
        now = Time.current
        rows = []

        if @@last_sw_saved && (dt = now - @@last_sw_saved[:time]) >= 0.15 && dt <= 2.5
          prev = @@last_sw_saved[:attrs]
          steps = [[(dt / 0.1).round, 1].max, 25].min

          (1..steps).each do |i|
            ratio = i.to_f / steps
            sample_time = @@last_sw_saved[:time] + (dt * ratio)
            row = attrs.dup

            %w[
              elbow_angle shoulder_angle phase_entry phase_push
              force_n force_left force_right
            ].each do |k|
              next if attrs[k].nil? || prev[k].nil?
              row[k] = (prev[k].to_f + (attrs[k].to_f - prev[k].to_f) * ratio).round
            end

            unless attrs["phase_pull"].nil? || prev["phase_pull"].nil?
              p0 = prev["phase_pull"].to_f % 360.0
              p1 = attrs["phase_pull"].to_f % 360.0
              diff = ((p1 - p0 + 540.0) % 360.0) - 180.0
              row["phase_pull"] = ((p0 + diff * ratio) % 360.0).round % 360
            end

            unless attrs["stroke_rate"].nil? || prev["stroke_rate"].nil?
              row["stroke_rate"] = (prev["stroke_rate"].to_f + (attrs["stroke_rate"].to_f - prev["stroke_rate"].to_f) * ratio).round(1)
            end

            rows << row.merge("created_at" => sample_time, "updated_at" => sample_time)
          end
        else
          rows << attrs.merge("created_at" => now, "updated_at" => now)
        end

        Telemetry.insert_all!(rows)
        @@last_sw_saved = { time: now, attrs: attrs }
        publish_mqtt_async(Telemetry.new(attrs))

        render json: {
          status: "ok",
          inserted: rows.size,
          active_session: true,
          pool_session_active: true
        }, status: :ok
      end

      def smartwatch_status
        session_active = !!@@active_pool_session["active"]
        ping = @@last_smartwatch_ping
        connected = !!(session_active && ping["last_seen"] && (Time.now - ping["last_seen"]) <= 20)
        is_left = ping["is_left"].nil? ? true : ping["is_left"]
        active_force = connected ? ping["force_n"].to_i : 0
        pad_live = !!(session_active && @@last_pad_touch["live_seen"] && (Time.now - @@last_pad_touch["live_seen"]) <= 3.0)
        pad2_live = !!(session_active && @@last_pad_2_touch["live_seen"] && (Time.now - @@last_pad_2_touch["live_seen"]) <= 3.0)

        render json: {
          connected: connected,
          hand: ping["hand"] || "Izquierda (Left)",
          is_left: is_left,
          battery: ping["battery"] || 100,
          uptime_sec: ping["uptime_sec"] || 0,
          elbow_angle: connected ? ping["elbow_angle"].to_i : 0,
          elbow_min: connected ? ping["elbow_min"].to_i : 0,
          elbow_max: connected ? ping["elbow_max"].to_i : 0,
          shoulder_angle: connected ? ping["shoulder_angle"].to_i : 0,
          shoulder_min: connected ? ping["shoulder_min"].to_i : 0,
          shoulder_max: connected ? ping["shoulder_max"].to_i : 0,
          phase_entry: connected ? ping["phase_entry"].to_i : 0,
          phase_pull: connected ? ping["phase_pull"].to_i : 0,
          phase_push: connected ? ping["phase_push"].to_i : 0,
          force_n: active_force,
          force_left: is_left ? active_force : 0,
          force_right: is_left ? 0 : active_force,
          strokes: connected ? ping["strokes"].to_i : 0,
          stroke_rate: connected ? ping["stroke_rate"].to_f.round(1) : 0.0,
          pad_live: pad_live,
          pad_live_force_n: pad_live ? @@last_pad_touch["live_force_n"] : 0.0,
          pad_live_weight_kg: pad_live ? @@last_pad_touch["live_weight_kg"] : 0.0,
          pad_live_contact_time: pad_live ? @@last_pad_touch["live_contact_time"] : 0.0,
          pad_side: @@last_pad_touch["pad_side"],
          pad_sensor: @@last_pad_touch["sensor_triggered"],
          pad_peak: @@last_pad_touch["peak_value"],
          pad_contact_time: @@last_pad_touch["contact_time"],
          pad_time: @@last_pad_touch["timestamp"],
          pad2_live: pad2_live,
          pad2_live_force_n: pad2_live ? @@last_pad_2_touch["live_force_n"] : 0.0,
          pad2_live_weight_kg: pad2_live ? @@last_pad_2_touch["live_weight_kg"] : 0.0,
          pad2_live_contact_time: pad2_live ? @@last_pad_2_touch["live_contact_time"] : 0.0,
          pad2_side: @@last_pad_2_touch["pad_side"],
          pad2_sensor: @@last_pad_2_touch["sensor_triggered"],
          pad2_peak: @@last_pad_2_touch["peak_value"],
          pad2_contact_time: @@last_pad_2_touch["contact_time"],
          pad2_time: @@last_pad_2_touch["timestamp"]
        }
      end

      def athletes
        render json: load_db["athletes"].map { |u| safe_user(u) }
      end

      # Devuelve el 100% de los entrenamientos guardados en PostgreSQL (sin límite)
      def sessions
        render json: load_all_sessions
      end

      def show_session
        record = find_training_session(params[:id])
        unless record
          return render json: { status: "error", message: "Entrenamiento no encontrado." }, status: :not_found
        end
        render json: record.to_api_json
      end

      # Devuelve las muestras crudas (10Hz / 20Hz) de un entrenamiento desde PostgreSQL
      def session_telemetry
        record = find_training_session(params[:id])
        unless record
          return render json: { status: "error", message: "Entrenamiento no encontrado." }, status: :not_found
        end

        samples = record.raw_telemetries_scope.map do |t|
          local_time = t.created_at.in_time_zone("America/Lima")
          {
            "id" => t.id,
            "timestamp" => local_time.strftime("%Y-%m-%d %H:%M:%S.%3N"),
            "hand" => t.hand,
            "is_left" => t.is_left,
            "arm_angle_360" => t.phase_pull,
            "elbow_angle" => t.elbow_angle,
            "wrist_angle" => t.shoulder_angle,
            "phase_entry" => t.phase_entry,
            "phase_push" => t.phase_push,
            "force_n" => t.force_n,
            "force_left" => t.force_left,
            "force_right" => t.force_right,
            "strokes" => t.strokes,
            "stroke_rate" => t.stroke_rate,
            "battery" => t.battery,
            "battery_voltage" => t.battery_voltage,
            "charging_qi" => t.charging_qi
          }
        end

        render json: {
          session: record.to_api_json,
          telemetry_count: samples.size,
          samples: samples
        }
      end

      # Descarga directa en CSV de TODOS los entrenamientos de la base de datos
      def export_sessions_csv
        list = load_all_sessions
        if params[:athlete].present? && params[:athlete] != "ALL"
          list = list.select { |s| s["athlete"] == params[:athlete] }
        end

        csv_body = "\uFEFF" + CSV.generate do |csv|
          csv << [
            "ID Sesion", "Atleta", "Fecha", "Inicio", "Fin", "Estilo", "Distancia",
            "Distancia (m)", "Piscina (m)", "Tiempo Total (s)", "Parcial 50m (s)",
            "Velocidad Media (m/s)", "T. Reaccion (s)", "T. Vuelta (s)",
            "Frec. Brazada (spm)", "Total Brazadas",
            "Plat.1 Fuerza Pico (N)", "Plat.1 Contacto (s)", "Plat.1 Vel. Salida (m/s)",
            "Plat.2 Fuerza Pico (N)", "Plat.2 Contacto (s)",
            "Angulo Brazo (deg)", "Angulo Muneca (deg)",
            "Fuerza Izq (N)", "Fuerza Der (N)", "Muestras Crudas BD"
          ]
          list.each do |s|
            elbow = s["elbow_angle"] || {}
            shoulder = s["shoulder_angle"] || {}
            fl = s["force_left"] || {}
            fr = s["force_right"] || {}
            csv << [
              s["id"], s["athlete"], s["date"], s["started_at"], s["ended_at"],
              s["style"], s["distance"], s["distance_m"], s["pool_length_m"],
              s["time_sec"], s["split_50m"], s["speed_ms"],
              s["reaction_time"], s["turn_time"],
              s["stroke_rate"], s["total_strokes"],
              s["pad1_peak_n"], s["pad1_contact_time"], s["takeoff_speed_ms"],
              s["pad2_peak_n"], s["pad2_contact_time"],
              elbow["phase_pull"] || elbow["avg"], shoulder["avg"],
              fl["avg"], fr["avg"], s["telemetry_count"]
            ]
          end
        end

        filename = "SWiiTroom_Historico_Completo_#{Time.current.in_time_zone('America/Lima').strftime('%Y%m%d_%H%M')}.csv"
        send_data csv_body, filename: filename, type: "text/csv; charset=utf-8", disposition: "attachment"
      end

      # Descarga directa en CSV de la telemetría cruda (10Hz/20Hz) de una sesión puntual
      def export_session_raw_csv
        record = find_training_session(params[:id])
        unless record
          return render plain: "Entrenamiento no encontrado.", status: :not_found
        end

        rows = record.raw_telemetries_scope
        csv_body = "\uFEFF" + CSV.generate do |csv|
          csv << [
            "ID Muestra", "ID Sesion", "Atleta", "Fecha y Hora (Lima)",
            "Origen / Mano", "Es Izquierda", "Angulo Brazo 360 (deg)",
            "Angulo Codo (deg)", "Rotacion Muneca (deg)",
            "Fase Entrada (deg)", "Fase Empuje (deg)",
            "Fuerza Activa (N)", "Fuerza Izq (N)", "Fuerza Der (N)",
            "Brazadas", "Frec. Brazada / T. Contacto",
            "Bateria (%)", "Voltaje (V)", "Carga Qi"
          ]
          if rows.any?
            rows.each do |t|
              local_time = t.created_at.in_time_zone("America/Lima")
              csv << [
                t.id, record.session_code, record.athlete,
                local_time.strftime("%Y-%m-%d %H:%M:%S.%3N"),
                t.hand, t.is_left, t.phase_pull, t.elbow_angle, t.shoulder_angle,
                t.phase_entry, t.phase_push, t.force_n, t.force_left, t.force_right,
                t.strokes, t.stroke_rate, t.battery, t.battery_voltage, t.charging_qi
              ]
            end
          else
            csv << [
              "-", record.session_code, record.athlete, record.session_date,
              "Sin muestras crudas en ventana de tiempo (sesion resumen o de referencia)",
              "", "", "", "", "", "", "", "", "", "", "", "", "", ""
            ]
          end
        end

        safe_athlete = record.athlete.to_s.gsub(/[^a-zA-Z0-9_-]+/, "_")
        filename = "SWiiTroom_Crudo_#{record.session_code}_#{safe_athlete}.csv"
        send_data csv_body, filename: filename, type: "text/csv; charset=utf-8", disposition: "attachment"
      end

      def admin_users
        return unless require_role!("admin")
        db = load_db
        render json: {
          admins: db["admins"].map { |u| safe_user(u) },
          coaches: db["coaches"].map { |u| safe_user(u) },
          athletes: db["athletes"].map { |u| safe_user(u) }
        }
      end

      def me
        if session[:user].is_a?(Hash) && session[:user]["email"].present?
          render json: { authenticated: true, user: session[:user] }
        else
          render json: { authenticated: false }
        end
      end

      def logout
        reset_session
        render json: { status: "success" }
      end

      def register
        db = load_db
        name = params[:name].to_s.strip
        email = params[:email].to_s.strip.downcase
        password = params[:password].to_s.strip
        role = params[:role].presence || "athlete"

        if name.empty? || email.empty? || password.length < 6
          return render json: { status: "error", message: "Completa todos los campos (contraseña mínimo 6 caracteres)." }, status: :bad_request
        end

        all_users = db["admins"] + db["coaches"] + db["athletes"]
        if all_users.any? { |u| u["email"].downcase == email }
          return render json: { status: "error", message: "Este correo electrónico ya se encuentra registrado." }, status: :bad_request
        end

        target_key = { "coach" => "coaches", "admin" => "admins", "athlete" => "athletes" }[role] || "athletes"
        new_user = { "name" => name, "email" => email, "password" => hash_password(password), "role" => role }
        db[target_key] << new_user
        save_db(db)

        public_user = safe_user(new_user)
        session[:user] = public_user
        render json: { status: "success", user: public_user }
      end

      def login
        db = load_db
        email = params[:email].to_s.strip.downcase
        password = params[:password].to_s.strip
        role = params[:role].presence || "athlete"

        target_key = { "coach" => "coaches", "admin" => "admins", "athlete" => "athletes" }[role] || "athletes"
        found = (db[target_key] || []).find { |u| u["email"].downcase == email }

        if found && valid_password?(found["password"], password)
          unless bcrypt_hash?(found["password"])
            found["password"] = hash_password(password)
            save_db(db)
          end
          public_user = safe_user(found)
          session[:user] = public_user
          render json: { status: "success", user: public_user }
        else
          render json: { status: "error", message: "Usuario, contraseña, correo o rol incorrectos." }, status: :unauthorized
        end
      end

      def recover
        render json: { status: "error", message: "Debes verificar el código enviado a tu correo electrónico." }, status: :forbidden
      end

      def recover_request
        db = load_db
        email = params[:email].to_s.strip.downcase
        user = find_user_by_email(db, email)

        unless user
          return render json: { status: "error", message: "No existe ninguna cuenta registrada con ese correo." }, status: :not_found
        end

        code = format("%06d", SecureRandom.random_number(1_000_000))
        db["recovery_codes"] ||= {}
        db["recovery_codes"][email] = {
          "code" => code,
          "expires_at" => (Time.now + 15 * 60).to_i
        }
        save_db(db)

        EmailService.send_recovery_code(to_email: email, user_name: user["name"], code: code)
        render json: { status: "success", message: "Enviamos un código de 6 dígitos a #{email}. Revisa tu bandeja de entrada o spam." }
      rescue => e
        Rails.logger.error("[recover_request] #{e.message}")
        render json: { status: "error", message: "Error al enviar el correo: #{e.message}" }, status: :internal_server_error
      end

      def recover_confirm
        db = load_db
        email = params[:email].to_s.strip.downcase
        code = params[:code].to_s.strip
        new_password = params[:new_password].to_s.strip

        if new_password.length < 6
          return render json: { status: "error", message: "La nueva contraseña debe tener al menos 6 caracteres." }, status: :bad_request
        end

        record = (db["recovery_codes"] || {})[email]
        if record.nil? || record["code"] != code
          return render json: { status: "error", message: "El código de verificación es incorrecto." }, status: :unauthorized
        end

        if Time.now.to_i > record["expires_at"].to_i
          db["recovery_codes"].delete(email)
          save_db(db)
          return render json: { status: "error", message: "El código ha expirado. Solicita uno nuevo." }, status: :unauthorized
        end

        user = find_user_by_email(db, email)
        unless user
          return render json: { status: "error", message: "Usuario no encontrado." }, status: :not_found
        end

        user["password"] = hash_password(new_password)
        db["recovery_codes"].delete(email)
        save_db(db)

        render json: { status: "success", message: "Contraseña actualizada con éxito para #{user['name']}. Ya puedes iniciar sesión." }
      end

      def session_status
        render json: @@active_pool_session
      end

      def session_start
        return unless require_role!("coach", "admin")
        if @@active_pool_session["active"]
          return render json: { status: "error", message: "Ya existe un entrenamiento activo en piscina." }, status: :bad_request
        end

        now_f = Time.now.to_f
        @@last_sw_saved = nil
        @@active_pool_session = {
          "active" => true,
          "athlete" => params[:athlete],
          "style" => params[:style] || "Crol / Libre",
          "distance" => params[:distance] || "50 m",
          "pool_length_m" => (params[:pool_length_m].to_i > 0 ? params[:pool_length_m].to_i : 25),
          "coach" => session.dig(:user, "name") || params[:coach] || "Pepe Gómez",
          "routine_title" => params[:routine_title] || "Sesión en Piscina",
          "start_timestamp" => now_f,
          "last_lap_timestamp" => now_f,
          "last_pad_a_timestamp" => now_f,
          "last_pad_b_timestamp" => nil,
          "laps" => 0,
          "last_lap_split" => 0.0,
          "live_speed_ms" => 0.0,
          "pad_b_count" => 0,
          "last_ab_split" => 0.0,
          "live_ab_speed_ms" => 0.0,
          "reaction_time" => 0.0,
          "turn_time" => 0.0,
          "pad1_peak_n" => 0.0,
          "pad1_contact_time" => 0.0,
          "pad2_peak_n" => 0.0,
          "pad2_contact_time" => 0.0
        }
        render json: { status: "success", session: @@active_pool_session }
      end

      def session_stop
        return unless require_role!("coach", "admin")
        unless @@active_pool_session["active"]
          return render json: { status: "error", message: "No hay ninguna sesión en curso." }, status: :bad_request
        end

        ensure_sessions_seeded!

        start_ts = @@active_pool_session["start_timestamp"].to_f
        started_at = Time.at(start_ts).utc
        ended_at = Time.current.utc
        elapsed = [1.0, (Time.now.to_f - start_ts)].max.round(3)

        dist_str = @@active_pool_session["distance"].to_s
        dist_m = dist_str.include?("1 km") ? 1000 : (dist_str[/\d+/]&.to_i || 50)
        pool_length_m = params[:pool_length_m].to_i > 0 ? params[:pool_length_m].to_i : (@@active_pool_session["pool_length_m"].to_i > 0 ? @@active_pool_session["pool_length_m"].to_i : 25)
        speed_ms = (dist_m.to_f / elapsed).round(2)
        split_50 = (dist_m <= 50 ? elapsed : (elapsed / (dist_m / 50.0))).round(2)

        session_all_scope = Telemetry.where("created_at >= ? AND created_at <= ?", started_at, ended_at)
        raw_count = session_all_scope.count

        session_sw_scope = session_all_scope.where("hand IS NULL OR hand NOT LIKE ?", "PAD_%")
        last = session_sw_scope.order(id: :desc).first ||
               Telemetry.where("hand IS NULL OR hand NOT LIKE ?", "PAD_%").order(id: :desc).first
        sw_active = last && (Time.now - last.created_at) <= 120

        elbow_avg = (sw_active && last.elbow_angle.to_i > 0) ? last.elbow_angle : 89
        elbow_min = (sw_active && last.elbow_min.to_i > 0) ? last.elbow_min : [0, elbow_avg - 3].max
        elbow_max = (sw_active && last.elbow_max.to_i > 0) ? last.elbow_max : [165, elbow_avg + 3].min

        shoulder_avg = (sw_active && last.shoulder_angle.to_i != 0) ? last.shoulder_angle : 0
        shoulder_min = (sw_active && last.shoulder_min.to_i != 0) ? last.shoulder_min : shoulder_avg
        shoulder_max = (sw_active && last.shoulder_max.to_i != 0) ? last.shoulder_max : shoulder_avg

        is_left = last.nil? || last.is_left.nil? ? true : last.is_left
        active_force = (sw_active && last.force_n.to_i > 0) ? last.force_n.to_i : 0

        if is_left
          f_left = (sw_active && last.force_left.to_i > 0) ? last.force_left.to_i : active_force
          f_right = 0
        else
          f_left = 0
          f_right = (sw_active && last.force_right.to_i > 0) ? last.force_right.to_i : active_force
        end

        clean_segments = sanitize_stroke_segments(params[:stroke_segments])
        segment_strokes = clean_segments.flat_map { |seg| seg["strokes"] || [] }
        total_strokes = if segment_strokes.any?
                          segment_strokes.size
                        else
                          session_sw_scope.maximum(:strokes).to_i
                        end

        avg_session_spm = session_sw_scope.where("stroke_rate > 0").average(:stroke_rate)
        spm = if segment_strokes.any?
                avg_dur = segment_strokes.sum.to_f / segment_strokes.size
                avg_dur > 0 ? (60.0 / avg_dur) : 0.0
              elsif avg_session_spm
                avg_session_spm.to_f
              elsif sw_active
                last.stroke_rate.to_f
              else
                0.0
              end

        pad1_peak = @@active_pool_session["pad1_peak_n"].to_f.round(2)
        pad1_contact = @@active_pool_session["pad1_contact_time"].to_f.round(3)
        pad2_peak = @@active_pool_session["pad2_peak_n"].to_f.round(2)
        pad2_contact = @@active_pool_session["pad2_contact_time"].to_f.round(3)
        takeoff_speed = (pad1_peak > 0 && pad1_contact > 0) ? ((0.5 * pad1_peak * pad1_contact) / 70.0).round(2) : 0.0

        metrics_payload = {
          "elbow_angle" => {
            "avg" => elbow_avg, "min" => elbow_min, "max" => elbow_max,
            "iqr" => [1.5, ((elbow_max - elbow_min) * 0.5).round(1)].max,
            "phase_entry" => (sw_active && last.phase_entry.to_i > 0) ? last.phase_entry : 30,
            "phase_pull" => (sw_active && last.phase_pull.to_i > 0) ? last.phase_pull : elbow_avg,
            "phase_push" => (sw_active && last.phase_push.to_i > 0) ? last.phase_push : 151
          },
          "shoulder_angle" => {
            "avg" => shoulder_avg, "min" => shoulder_min, "max" => shoulder_max,
            "iqr" => [1.5, ((shoulder_max - shoulder_min) * 0.5).round(1)].max
          },
          "force_left" => f_left > 0 ? {
            "avg" => f_left, "min" => [0, f_left - 14].max, "max" => f_left + 14,
            "strokes" => [[0, f_left - 6].max, f_left + 2, [0, f_left - 3].max, f_left + 8, [0, f_left - 2].max, f_left + 2]
          } : { "avg" => 0, "min" => 0, "max" => 0, "strokes" => [0, 0, 0, 0, 0, 0] },
          "force_right" => f_right > 0 ? {
            "avg" => f_right, "min" => [0, f_right - 14].max, "max" => f_right + 14,
            "strokes" => [[0, f_right - 5].max, f_right + 3, [0, f_right - 2].max, f_right + 7, [0, f_right - 1].max, f_right + 3]
          } : { "avg" => 0, "min" => 0, "max" => 0, "strokes" => [0, 0, 0, 0, 0, 0] },
          "stroke_segments" => clean_segments
        }

        record = TrainingSession.create!(
          session_code: TrainingSession.next_session_code,
          athlete: @@active_pool_session["athlete"] || "Atleta",
          coach: @@active_pool_session["coach"],
          routine_title: @@active_pool_session["routine_title"],
          session_date: Time.current.in_time_zone("America/Lima").strftime("%Y-%m-%d"),
          started_at: started_at,
          ended_at: ended_at,
          style: @@active_pool_session["style"] || "Crol / Libre",
          distance: @@active_pool_session["distance"] || "50 m",
          distance_m: dist_m,
          pool_length_m: pool_length_m,
          time_sec: elapsed,
          split_50m: split_50,
          reaction_time: @@active_pool_session["reaction_time"].to_f.round(3),
          turn_time: @@active_pool_session["turn_time"].to_f.round(3),
          stroke_rate: spm.round(1),
          speed_ms: speed_ms,
          total_strokes: total_strokes,
          pad1_peak_n: pad1_peak,
          pad1_contact_time: pad1_contact,
          takeoff_speed_ms: takeoff_speed,
          pad2_peak_n: pad2_peak,
          pad2_contact_time: pad2_contact,
          telemetry_count: raw_count,
          metrics_json: JSON.generate(metrics_payload)
        )

        @@active_pool_session["active"] = false
        @@last_sw_saved = nil
        render json: { status: "success", session: record.to_api_json }
      end

      def activities
        db = load_db
        render json: (db["routines"][params[:athlete]] || [])
      end

      def add_activity
        return unless require_role!("coach", "admin")
        db = load_db
        athlete = params[:athlete]
        db["routines"][athlete] ||= []
        db["routines"][athlete] << {
          "id" => "rut-#{Time.now.to_i}",
          "style" => params[:style] || "Crol / Libre",
          "distance" => params[:distance] || "100 m",
          "title" => params[:title],
          "desc" => params[:desc],
          "assigned_by" => session.dig(:user, "name") || params[:assigned_by] || "Entrenador",
          "date" => Time.now.strftime("%Y-%m-%d")
        }
        save_db(db)
        render json: { status: "success" }
      end

      def pool_pad_touch
        unless @@active_pool_session["active"]
          render json: {
            status: "ignored",
            message: "Sin entrenamiento activo",
            active_session: false
          }, status: :ok
          return
        end

        pad_side = params[:pad_side].presence || "PLATAFORMA_1"
        sensor_num = params[:sensor_triggered].to_i
        peak_val = params[:peak_value].to_f.round(2)
        contact_sec = params[:contact_time].to_f.round(3)

        touch_data = {
          "pad_side" => pad_side,
          "sensor_triggered" => sensor_num,
          "peak_value" => peak_val,
          "contact_time" => contact_sec,
          "timestamp" => Time.now.strftime("%H:%M:%S"),
          "live_seen" => nil,
          "live_force_n" => 0.0,
          "live_weight_kg" => 0.0,
          "live_contact_time" => 0.0
        }

        if pad_side == "PLATAFORMA_2"
          @@last_pad_2_touch = touch_data
          track_active_pad_metrics!(:pad2, peak_val, contact_sec)
          register_pad_b_split!(contact_sec)
        else
          @@last_pad_touch = touch_data
          track_active_pad_metrics!(:pad1, peak_val, contact_sec)
          register_pad_lap!(contact_sec)
        end

        render json: {
          status: "ok",
          pad_side: pad_side,
          sensor_triggered: sensor_num,
          peak_value: peak_val,
          contact_time: contact_sec,
          laps: @@active_pool_session["laps"],
          last_lap_split: @@active_pool_session["last_lap_split"],
          live_speed_ms: @@active_pool_session["live_speed_ms"],
          pad_b_count: @@active_pool_session["pad_b_count"],
          last_ab_split: @@active_pool_session["last_ab_split"],
          live_ab_speed_ms: @@active_pool_session["live_ab_speed_ms"],
          active_session: true
        }
      end

      private

      def track_active_pad_metrics!(pad_key, force_n, contact_sec)
        return unless @@active_pool_session["active"]
        f = force_n.to_f.round(2)
        t = contact_sec.to_f.round(3)
        if pad_key == :pad2
          @@active_pool_session["pad2_peak_n"] = f if f > @@active_pool_session["pad2_peak_n"].to_f
          @@active_pool_session["pad2_contact_time"] = t if t > 0
        else
          @@active_pool_session["pad1_peak_n"] = f if f > @@active_pool_session["pad1_peak_n"].to_f
          @@active_pool_session["pad1_contact_time"] = t if t > 0
        end
      end

      def sanitize_stroke_segments(raw_segments)
        return [] unless raw_segments.is_a?(Array)
        raw_segments.map do |seg|
          h = seg.respond_to?(:to_unsafe_h) ? seg.to_unsafe_h : seg.to_h
          {
            "number" => h["number"].to_i,
            "route" => h["route"].to_s,
            "strokes" => Array(h["strokes"]).map { |v| v.to_f.round(2) },
            "active" => false,
            "startedAt" => h["startedAt"],
            "endedAt" => h["endedAt"],
            "pushForceN" => h["pushForceN"].to_f.round(2),
            "pushContactSec" => h["pushContactSec"].to_f.round(3)
          }
        end
      end

      def ensure_sessions_seeded!
        return false unless TrainingSession.ensure_table!
        return true if TrainingSession.exists?

        legacy_sessions = if File.exist?(DB_FILE)
                            (JSON.parse(File.read(DB_FILE))["sessions"] rescue nil)
                          end
        legacy_sessions = default_db["sessions"] if legacy_sessions.blank?

        legacy_sessions.each do |s|
          next if TrainingSession.exists?(session_code: s["id"])
          metrics_payload = {
            "elbow_angle" => s["elbow_angle"],
            "shoulder_angle" => s["shoulder_angle"],
            "force_left" => s["force_left"],
            "force_right" => s["force_right"],
            "stroke_segments" => s["stroke_segments"] || []
          }
          TrainingSession.create!(
            session_code: s["id"],
            athlete: s["athlete"],
            session_date: s["date"],
            style: s["style"],
            distance: s["distance"],
            distance_m: s["distance_m"].to_i,
            pool_length_m: (s["pool_length_m"] || 25).to_i,
            time_sec: s["time_sec"].to_f,
            split_50m: s["split_50m"].to_f,
            reaction_time: s["reaction_time"].to_f,
            turn_time: s["turn_time"].to_f,
            stroke_rate: s["stroke_rate"].to_f,
            speed_ms: s["speed_ms"].to_f,
            total_strokes: s["total_strokes"].to_i,
            telemetry_count: 0,
            metrics_json: JSON.generate(metrics_payload)
          )
        end
        true
      rescue => e
        Rails.logger.error("[ensure_sessions_seeded!] #{e.message}")
        false
      end

      def load_all_sessions
        if ensure_sessions_seeded!
          TrainingSession.order(session_date: :asc, id: :asc).map(&:to_api_json)
        else
          load_db["sessions"] || []
        end
      end

      def find_training_session(identifier)
        return nil unless ensure_sessions_seeded!
        TrainingSession.find_by(session_code: identifier) || TrainingSession.find_by(id: identifier.to_i)
      end

      def record_smartwatch_ping!
        sample = if params[:samples].is_a?(Array) && params[:samples].any?
                   params[:samples].last
                 elsif params[:telemetry].is_a?(ActionController::Parameters)
                   params[:telemetry]
                 else
                   params
                 end

        hand_val = sample[:hand].to_s
        if hand_val.start_with?("PAD_")
          force_n = sample[:force_n].to_f.round(2)
          contact_sec = (sample[:stroke_rate].to_f > 0 ? sample[:stroke_rate].to_f : sample[:uptime_sec].to_f).round(3)
          is_pad_2 = hand_val.include?("PLATAFORMA_2")
          target_pad = is_pad_2 ? @@last_pad_2_touch : @@last_pad_touch

          target_pad["pad_side"] = is_pad_2 ? "PLATAFORMA_2" : "PLATAFORMA_1"
          target_pad["live_seen"] = Time.now
          target_pad["live_force_n"] = force_n
          target_pad["live_weight_kg"] = (force_n / 9.81).round(2)
          target_pad["live_contact_time"] = contact_sec
          target_pad["timestamp"] = Time.now.strftime("%H:%M:%S")
          track_active_pad_metrics!(is_pad_2 ? :pad2 : :pad1, force_n, contact_sec)
          return
        end

        @@last_smartwatch_ping["last_seen"] = Time.now
        @@last_smartwatch_ping["hand"] = hand_val unless hand_val.empty?
        unless sample[:is_left].nil?
          @@last_smartwatch_ping["is_left"] = ActiveModel::Type::Boolean.new.cast(sample[:is_left])
        end

        %w[
          battery uptime_sec elbow_angle elbow_min elbow_max
          shoulder_angle shoulder_min shoulder_max
          phase_entry phase_pull phase_push
          force_n force_left force_right strokes
        ].each do |key|
          @@last_smartwatch_ping[key] = sample[key].to_i unless sample[key].nil?
        end

        @@last_smartwatch_ping["stroke_rate"] = sample[:stroke_rate].to_f unless sample[:stroke_rate].nil?
      end

      def register_pad_lap!(contact_sec)
        return unless @@active_pool_session["active"] && @@active_pool_session["start_timestamp"]

        now_f = Time.now.to_f
        @@active_pool_session["turn_time"] = contact_sec.to_f.round(3) if contact_sec.to_f > 0

        last_ts = (@@active_pool_session["last_lap_timestamp"] || @@active_pool_session["start_timestamp"]).to_f
        split = (now_f - last_ts).round(3)

        if split >= 3.0
          @@active_pool_session["laps"] = @@active_pool_session["laps"].to_i + 1
          @@active_pool_session["last_lap_split"] = split
          @@active_pool_session["last_lap_timestamp"] = now_f
          @@active_pool_session["last_pad_a_timestamp"] = now_f

          dist_str = @@active_pool_session["distance"].to_s
          dist_m = dist_str.include?("1 km") ? 1000 : (dist_str[/\d+/]&.to_i || 50)
          lap_distance = dist_m < 50 ? dist_m.to_f : 50.0
          @@active_pool_session["live_speed_ms"] = (lap_distance / split).round(2)
        end
      end

      def register_pad_b_split!(contact_sec)
        return unless @@active_pool_session["active"] && @@active_pool_session["start_timestamp"]

        now_f = Time.now.to_f
        @@active_pool_session["turn_time"] = contact_sec.to_f.round(3) if contact_sec.to_f > 0

        last_b = @@active_pool_session["last_pad_b_timestamp"]
        return if last_b && (now_f - last_b.to_f) < 3.0

        ref_a = (@@active_pool_session["last_pad_a_timestamp"] || @@active_pool_session["start_timestamp"]).to_f
        ab_split = (now_f - ref_a).round(3)

        if ab_split >= 1.0
          @@active_pool_session["pad_b_count"] = @@active_pool_session["pad_b_count"].to_i + 1
          @@active_pool_session["last_ab_split"] = ab_split
          @@active_pool_session["last_pad_b_timestamp"] = now_f

          dist_str = @@active_pool_session["distance"].to_s
          dist_m = dist_str.include?("1 km") ? 1000 : (dist_str[/\d+/]&.to_i || 50)
          leg_distance = dist_m <= 25 ? dist_m.to_f : 25.0
          @@active_pool_session["live_ab_speed_ms"] = (leg_distance / ab_split).round(2)
        end
      end

      def publish_mqtt_async(telemetry)
        Thread.new do
          begin
            MqttPublisher.publish_telemetry(telemetry)
          rescue => e
            Rails.logger.warn("[MqttPublisher] #{e.message}")
          end
        end
      end

      def hash_password(plain)
        BCrypt::Password.create(plain).to_s
      end

      def bcrypt_hash?(value)
        value.to_s.start_with?("$2a$", "$2b$", "$2y$")
      end

      def valid_password?(stored, plain)
        return false if stored.to_s.empty? || plain.to_s.empty?
        if bcrypt_hash?(stored)
          BCrypt::Password.new(stored) == plain
        else
          stored == plain
        end
      rescue BCrypt::Errors::InvalidHash
        false
      end

      def safe_user(user)
        { "name" => user["name"], "email" => user["email"], "role" => user["role"] }
      end

      def find_user_by_email(db, email)
        ["athletes", "coaches", "admins"].each do |group|
          found = (db[group] || []).find { |u| u["email"].downcase == email }
          return found if found
        end
        nil
      end

      def require_role!(*allowed_roles)
        current_role = session.dig(:user, "role")
        if current_role && allowed_roles.include?(current_role)
          true
        else
          render json: { status: "error", message: "Acceso denegado: permisos insuficientes." }, status: :forbidden
          false
        end
      end

      def telemetry_params
        params.fetch(:telemetry, params).permit(
          :hand, :is_left, :battery, :battery_voltage, :charging_qi,
          :uptime_sec, :elbow_angle, :elbow_min, :elbow_max,
          :shoulder_angle, :shoulder_min, :shoulder_max,
          :phase_entry, :phase_pull, :phase_push,
          :force_n, :force_left, :force_right,
          :strokes, :stroke_rate
        )
      end

      # Guarda usuarios y rutinas en PostgreSQL (app_stores) con respaldo local
      def load_db
        stored = AppStore.read_json(APP_STORE_KEY)
        return stored if stored.is_a?(Hash) && stored["athletes"].is_a?(Array)

        initial = if File.exist?(DB_FILE)
                    JSON.parse(File.read(DB_FILE)) rescue default_db
                  else
                    default_db
                  end
        initial.delete("sessions")
        AppStore.write_json(APP_STORE_KEY, initial)
        initial
      end

      def save_db(db)
        clean = db.dup
        clean.delete("sessions")
        AppStore.write_json(APP_STORE_KEY, clean)
        File.write(DB_FILE, JSON.pretty_generate(clean)) rescue nil
      end

      def default_db
        {
          "admins" => [{ "name" => "Administrador General", "email" => "admin@swiitroom.com", "password" => "admin123", "role" => "admin" }],
          "coaches" => [{ "name" => "Pepe Gómez", "email" => "coach@swiitroom.com", "password" => "coach123", "role" => "coach" }],
          "athletes" => [
            { "name" => "Mario Peinado", "email" => "atleta@swiitroom.com", "password" => "atleta123", "role" => "athlete" },
            { "name" => "Pepe Juárez", "email" => "pepej@swiitroom.com", "password" => "123", "role" => "athlete" },
            { "name" => "Jaime Pastor", "email" => "jaime@swiitroom.com", "password" => "123", "role" => "athlete" }
          ],
          "recovery_codes" => {},
          "routines" => {
            "Mario Peinado" => [
              { "id" => "rut-101", "style" => "Crol / Libre", "distance" => "100 m", "title" => "Velocidad Anaeróbica 100m", "desc" => "Salida explosiva desde pad (tiempo de reacción < 0.65s), mantener codo alto (EVF > 85°) en tracción y viraje rápido en 50m.", "assigned_by" => "Pepe Gómez", "date" => "2026-11-05" },
              { "id" => "rut-102", "style" => "Mariposa", "distance" => "50 m", "title" => "Potencia de Brazada en Mariposa", "desc" => "Enfoque en simetría de tracción entre brazo izquierdo y derecho. Frecuencia objetivo: 56 brazadas/min.", "assigned_by" => "Pepe Gómez", "date" => "2026-11-07" }
            ],
            "Pepe Juárez" => [
              { "id" => "rut-103", "style" => "Espalda", "distance" => "200 m", "title" => "Resistencia Aeróbica en Espalda", "desc" => "Mantener rolido constante, entrada limpia del hombro a 32° y viraje < 1.25s.", "assigned_by" => "Pepe Gómez", "date" => "2026-11-06" }
            ]
          },
          "sessions" => [
            { "id" => "SES-001", "athlete" => "Mario Peinado", "date" => "2026-10-20", "style" => "Crol / Libre", "distance" => "50 m", "distance_m" => 50, "time_sec" => 25.40, "split_50m" => 25.40, "reaction_time" => 0.64, "turn_time" => 1.18, "stroke_rate" => 56.5, "speed_ms" => 1.97, "elbow_angle" => { "avg" => 88, "min" => 84, "max" => 92, "iqr" => 4.2, "phase_entry" => 32, "phase_pull" => 88, "phase_push" => 148 }, "shoulder_angle" => { "avg" => 54, "min" => 49, "max" => 58, "iqr" => 3.5 }, "force_left" => { "avg" => 425, "min" => 405, "max" => 442, "strokes" => [420, 428, 415, 435, 422, 430] }, "force_right" => { "avg" => 440, "min" => 420, "max" => 455, "strokes" => [438, 445, 432, 450, 436, 442] } },
            { "id" => "SES-002", "athlete" => "Mario Peinado", "date" => "2026-10-24", "style" => "Crol / Libre", "distance" => "100 m", "distance_m" => 100, "time_sec" => 54.80, "split_50m" => 26.50, "reaction_time" => 0.62, "turn_time" => 1.15, "stroke_rate" => 54.2, "speed_ms" => 1.82, "elbow_angle" => { "avg" => 89, "min" => 85, "max" => 93, "iqr" => 3.8, "phase_entry" => 31, "phase_pull" => 89, "phase_push" => 150 }, "shoulder_angle" => { "avg" => 55, "min" => 50, "max" => 59, "iqr" => 3.1 }, "force_left" => { "avg" => 418, "min" => 398, "max" => 435, "strokes" => [415, 422, 410, 428, 416, 420] }, "force_right" => { "avg" => 432, "min" => 412, "max" => 448, "strokes" => [430, 436, 425, 442, 428, 434] } },
            { "id" => "SES-006", "athlete" => "Mario Peinado", "date" => "2026-11-07", "style" => "Crol / Libre", "distance" => "100 m", "distance_m" => 100, "time_sec" => 53.15, "split_50m" => 25.80, "reaction_time" => 0.59, "turn_time" => 1.11, "stroke_rate" => 56.8, "speed_ms" => 1.88, "elbow_angle" => { "avg" => 91, "min" => 88, "max" => 94, "iqr" => 2.5, "phase_entry" => 30, "phase_pull" => 91, "phase_push" => 155 }, "shoulder_angle" => { "avg" => 57, "min" => 54, "max" => 60, "iqr" => 2.4 }, "force_left" => { "avg" => 438, "min" => 422, "max" => 452, "strokes" => [432, 440, 435, 446, 436, 440] }, "force_right" => { "avg" => 448, "min" => 434, "max" => 460, "strokes" => [445, 450, 442, 456, 446, 450] } },
            { "id" => "SES-007", "athlete" => "Pepe Juárez", "date" => "2026-11-02", "style" => "Crol / Libre", "distance" => "50 m", "distance_m" => 50, "time_sec" => 26.20, "split_50m" => 26.20, "reaction_time" => 0.65, "turn_time" => 1.21, "stroke_rate" => 53.8, "speed_ms" => 1.91, "elbow_angle" => { "avg" => 86, "min" => 82, "max" => 90, "iqr" => 3.6, "phase_entry" => 34, "phase_pull" => 86, "phase_push" => 145 }, "shoulder_angle" => { "avg" => 53, "min" => 49, "max" => 57, "iqr" => 3.2 }, "force_left" => { "avg" => 415, "min" => 398, "max" => 430, "strokes" => [410, 418, 412, 422, 414, 416] }, "force_right" => { "avg" => 408, "min" => 390, "max" => 424, "strokes" => [405, 412, 404, 415, 406, 408] } },
            { "id" => "SES-009", "athlete" => "Jaime Pastor", "date" => "2026-11-05", "style" => "Crol / Libre", "distance" => "50 m", "distance_m" => 50, "time_sec" => 24.95, "split_50m" => 24.95, "reaction_time" => 0.58, "turn_time" => 1.09, "stroke_rate" => 58.4, "speed_ms" => 2.00, "elbow_angle" => { "avg" => 91, "min" => 88, "max" => 94, "iqr" => 2.6, "phase_entry" => 29, "phase_pull" => 91, "phase_push" => 156 }, "shoulder_angle" => { "avg" => 58, "min" => 55, "max" => 61, "iqr" => 2.5 }, "force_left" => { "avg" => 450, "min" => 435, "max" => 465, "strokes" => [448, 452, 445, 458, 449, 451] }, "force_right" => { "avg" => 455, "min" => 440, "max" => 470, "strokes" => [452, 458, 450, 462, 454, 456] } }
          ]
        }
      end
    end
  end
end
