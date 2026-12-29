package com.example.dosebuddy.controller;

import com.example.dosebuddy.dto.AdherenceStatsDto;
import com.example.dosebuddy.dto.DailySummaryDto;
import com.example.dosebuddy.dto.IntakeLogDto;
import com.example.dosebuddy.dto.MarkDoseRequest;
import com.example.dosebuddy.model.IntakeLog;
import com.example.dosebuddy.model.Medication;
import com.example.dosebuddy.model.User;
import com.example.dosebuddy.repository.IntakeLogRepository;
import com.example.dosebuddy.repository.MedicationRepository;
import com.example.dosebuddy.repository.UserRepository;
import com.example.dosebuddy.security.UserPrincipal;
import com.example.dosebuddy.service.ActivityService;
import com.example.dosebuddy.service.CaregiverAccessService;
import com.example.dosebuddy.service.ScheduledDoseService;
import com.example.dosebuddy.service.StreakService;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.data.domain.PageRequest;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.*;
import org.springframework.transaction.annotation.Transactional;

import java.time.LocalDate;
import java.time.LocalDateTime;
import java.time.LocalTime;
import java.util.*;
import java.util.stream.Collectors;

@RestController
@RequestMapping("/api/logs")
@CrossOrigin("*")
public class IntakeLogController {

    private final IntakeLogRepository logRepo;
    private final UserRepository userRepo;
    private final MedicationRepository medRepo;
    private final ActivityService activityService;
    private final CaregiverAccessService caregiverAccess;
    private final ScheduledDoseService scheduledDoseService;
    private final StreakService streakService;

    public IntakeLogController(IntakeLogRepository logRepo,
                               UserRepository userRepo,
                               MedicationRepository medRepo,
                               ActivityService activityService,
                               ScheduledDoseService scheduledDoseService,
                               StreakService streakService,
                               CaregiverAccessService caregiverAccess) {
        this.logRepo = logRepo;
        this.userRepo = userRepo;
        this.medRepo = medRepo;
        this.activityService = activityService;
        this.caregiverAccess = caregiverAccess;
        this.scheduledDoseService = scheduledDoseService;
        this.streakService = streakService;
    }

    @PostMapping("/mark")
    @Transactional
    public ResponseEntity<?> markDose(@RequestBody MarkDoseRequest req,
                                      @AuthenticationPrincipal UserPrincipal principal) {
        if (req.getMedicationId() == null ||
                req.getDate() == null || req.getTime() == null) {
            return ResponseEntity.badRequest().body("Missing required fields");
        }

        Medication med = medRepo.findByIdForUpdate(req.getMedicationId()).orElse(null);
        if (med == null) {
            return ResponseEntity.badRequest().body("Medication not found");
        }
        User marker = med.getUser();
        if (marker == null || !marker.getId().equals(principal.getUserId())) {
            return ResponseEntity.status(HttpStatus.FORBIDDEN).body("Access denied");
        }

        LocalDate date;
        LocalTime time;
        try {
            date = LocalDate.parse(req.getDate());
            time = LocalTime.parse(req.getTime());
        } catch (Exception e) {
            return ResponseEntity.badRequest().body("Invalid date or time format");
        }

        final LocalTime scheduledTime = time.withSecond(0).withNano(0);
        if (med.getStartDate() == null || med.getEndDate() == null ||
                date.isBefore(med.getStartDate()) || date.isAfter(med.getEndDate()) ||
                med.getTimes() == null || med.getTimes().stream().noneMatch(
                        scheduled -> scheduled.getTimeOfDay() != null &&
                                scheduled.getTimeOfDay().withSecond(0).withNano(0).equals(scheduledTime))) {
            return ResponseEntity.badRequest().body("Dose is not on the current medication schedule");
        }
        String status = req.getStatus() == null || req.getStatus().isBlank()
                ? "TAKEN" : req.getStatus().toUpperCase(Locale.ROOT);
        if (!Set.of("TAKEN", "MISSED", "SKIPPED").contains(status)) {
            return ResponseEntity.badRequest().body("Invalid dose status");
        }
        LocalDateTime scheduledAt = LocalDateTime.of(date, scheduledTime);
        LocalDateTime now = LocalDateTime.now();
        if ("TAKEN".equals(status) && scheduledAt.isAfter(now)) {
            return ResponseEntity.badRequest().body("Dose is not yet due");
        }
        if (!"MISSED".equals(status) && !scheduledAt.plusHours(1).isAfter(now)) {
            return ResponseEntity.badRequest().body("Dose deadline passed");
        }
        if ("MISSED".equals(status) && scheduledAt.plusHours(1).isAfter(now)) {
            return ResponseEntity.badRequest().body("Dose deadline has not passed");
        }
        Optional<IntakeLog> existing = logRepo.findByMarkerAndMedicationAndDateAndTime(marker, med, date, scheduledTime);
        if (existing.isPresent() && Set.of("TAKEN", "MISSED", "SKIPPED").contains(
                String.valueOf(existing.get().getStatus()).toUpperCase(Locale.ROOT))) {
            return ResponseEntity.status(HttpStatus.CONFLICT).body("Dose already final");
        }
        IntakeLog log = existing.orElseGet(IntakeLog::new);
        log.setMarker(marker);
        log.setMedication(med);
        log.setDate(date);
        log.setTime(scheduledTime);
        log.setStatus(status);
        log.setScheduledTime(scheduledAt);
        log.setTakenTime(null);
        log.setMissedTime(null);

        if ("TAKEN".equalsIgnoreCase(status)) {
            log.setTakenTime(LocalDateTime.now());
        } else if ("MISSED".equalsIgnoreCase(status)) {
            log.setMissedTime(LocalDateTime.now());
        }

        logRepo.save(log);

        String activityMessage;
        String activityType;
        if ("TAKEN".equalsIgnoreCase(status)) {
            activityMessage = String.format("Took %s (%s) at %s", med.getName(), med.getDosage(), time.toString().substring(0, 5));
            activityType = "DOSE_TAKEN";
        } else if ("MISSED".equalsIgnoreCase(status)) {
            activityMessage = String.format("Missed %s (%s) scheduled for %s", med.getName(), med.getDosage(), time.toString().substring(0, 5));
            activityType = "DOSE_MISSED";
        } else {
            activityMessage = String.format("Scheduled %s (%s) for %s", med.getName(), med.getDosage(), time.toString().substring(0, 5));
            activityType = "DOSE_SCHEDULED";
        }
        
        activityService.logActivity(marker, activityType, activityMessage, "INTAKE_LOG", log.getId());

        streakService.recalculate(marker.getId());

        return ResponseEntity.ok().build();
    }

    @GetMapping("/history/{userId}")
    public ResponseEntity<?> getHistory(@PathVariable Long userId,
                                        @RequestParam(defaultValue = "0") int page,
                                        @RequestParam(defaultValue = "100") int size,
                                        @AuthenticationPrincipal UserPrincipal principal) {
        User marker = userRepo.findById(userId).orElse(null);
        if (marker == null) {
            return ResponseEntity.badRequest().body("User not found");
        }
        if (!canAccessUser(marker, principal)) {
            return ResponseEntity.status(HttpStatus.FORBIDDEN).body("Access denied");
        }

        int safePage = Math.max(0, page);
        int safeSize = Math.min(500, Math.max(1, size));
        List<IntakeLog> logs = logRepo.findByMarkerOrderByDateDescTimeDesc(
                marker, PageRequest.of(safePage, safeSize)).getContent();

        List<IntakeLogDto> dtoList = logs.stream()
                .map(l -> new IntakeLogDto(
                        l.getId(),
                        l.getDate().toString(),
                        l.getTime().toString().substring(0, 5),
                        l.getMedication().getId(),
                        l.getMedication().getName(),
                        l.getMedication().getDosage(),
                        l.getStatus()
                ))
                .collect(Collectors.toList());

        return ResponseEntity.ok(dtoList);
    }

    @GetMapping("/today/{userId}")
    public ResponseEntity<?> getTodayLogs(@PathVariable Long userId,
                                          @AuthenticationPrincipal UserPrincipal principal) {
        User marker = userRepo.findById(userId).orElse(null);
        if (marker == null) {
            return ResponseEntity.badRequest().body("User not found");
        }
        if (!canAccessUser(marker, principal)) {
            return ResponseEntity.status(HttpStatus.FORBIDDEN).body("Access denied");
        }

        LocalDate today = LocalDate.now();
        ScheduledDoseService.Summary summary = scheduledDoseService.summarize(
                marker, today, today, LocalDateTime.now());

        List<IntakeLogDto> dtoList = summary.doses().stream()
                .map(d -> new IntakeLogDto(
                        d.logId(),
                        d.date().toString(),
                        d.time().toString().substring(0, 5),
                        d.medicationId(),
                        d.medicationName(),
                        d.dosage(),
                        d.status()
                ))
                .collect(Collectors.toList());

        return ResponseEntity.ok(dtoList);
    }

    @GetMapping("/summary/week/{userId}")
    public ResponseEntity<?> getWeeklySummary(@PathVariable Long userId,
                                              @AuthenticationPrincipal UserPrincipal principal) {
        User marker = userRepo.findById(userId).orElse(null);
        if (marker == null) {
            return ResponseEntity.badRequest().body("User not found");
        }
        if (!canAccessUser(marker, principal)) {
            return ResponseEntity.status(HttpStatus.FORBIDDEN).body("Access denied");
        }

        LocalDate today = LocalDate.now();
        LocalDate start = today.minusDays(6);

        ScheduledDoseService.Summary summary = scheduledDoseService.summarize(
                marker, start, today, LocalDateTime.now());

        List<DailySummaryDto> result = new ArrayList<>();
        for (int i = 0; i < 7; i++) {
            LocalDate d = start.plusDays(i);
            ScheduledDoseService.DailyCounts counts = summary.daily().get(d);
            int taken = counts == null ? 0 : counts.taken();
            int missed = counts == null ? 0 : counts.missed();
            result.add(new DailySummaryDto(d.toString(), taken, missed));
        }

        return ResponseEntity.ok(result);
    }

    @GetMapping("/summary/{userId}")
    public ResponseEntity<?> getSummary(@PathVariable Long userId,
                                        @RequestParam(defaultValue = "7") int days,
                                        @AuthenticationPrincipal UserPrincipal principal) {
        User marker = userRepo.findById(userId).orElse(null);
        if (marker == null) {
            return ResponseEntity.badRequest().body("User not found");
        }
        if (!canAccessUser(marker, principal)) {
            return ResponseEntity.status(HttpStatus.FORBIDDEN).body("Access denied");
        }

        LocalDate today = LocalDate.now();
        int safeDays = Math.min(3650, Math.max(1, days));
        LocalDate start = today.minusDays(safeDays - 1L);
        ScheduledDoseService.Summary summary = scheduledDoseService.summarize(
                marker, start, today, LocalDateTime.now());

        List<DailySummaryDto> result = new ArrayList<>(safeDays);
        for (int i = 0; i < safeDays; i++) {
            LocalDate date = start.plusDays(i);
            ScheduledDoseService.DailyCounts counts = summary.daily().get(date);
            result.add(new DailySummaryDto(date.toString(),
                    counts == null ? 0 : counts.taken(),
                    counts == null ? 0 : counts.missed()));
        }
        return ResponseEntity.ok(result);
    }

    @PostMapping("/mark-missed-batch")
    @Transactional
    public ResponseEntity<?> markMissedBatch(@RequestBody List<MarkDoseRequest> requests,
                                             @AuthenticationPrincipal UserPrincipal principal) {
        if (requests == null || requests.isEmpty()) {
            return ResponseEntity.ok("No entries to process");
        }

        Set<Long> medicationIds = new HashSet<>();
        LocalDate firstDate = null;
        LocalDate lastDate = null;
        for (MarkDoseRequest req : requests) {
            if (req.getMedicationId() == null || req.getDate() == null || req.getTime() == null) continue;
            try {
                LocalDate date = LocalDate.parse(req.getDate());
                LocalTime.parse(req.getTime());
                medicationIds.add(req.getMedicationId());
                if (firstDate == null || date.isBefore(firstDate)) firstDate = date;
                if (lastDate == null || date.isAfter(lastDate)) lastDate = date;
            } catch (Exception ignored) {
                // Preserve the batch endpoint's behavior of skipping malformed rows.
            }
        }
        if (medicationIds.isEmpty()) return ResponseEntity.ok(Map.of("created", 0));
        Map<Long, Medication> medicines = new HashMap<>();
        List<Long> requestedIds = new ArrayList<>(medicationIds);
        for (int start = 0; start < requestedIds.size(); start += 200) {
            for (Medication med : medRepo.findAllWithUserByIds(
                    requestedIds.subList(start, Math.min(start + 200, requestedIds.size()))))
                medicines.put(med.getId(), med);
        }
        medicines.values().removeIf(med -> med.getUser() == null || !med.getUser().getId().equals(principal.getUserId()));
        if (medicines.isEmpty()) return ResponseEntity.ok(Map.of("created", 0));
        // Use the same per-medication lock as direct marking before reading logs.
        for (Long medicationId : medicines.keySet().stream().sorted().toList()) {
            if (medRepo.findByIdForUpdate(medicationId).isEmpty()) medicines.remove(medicationId);
        }
        if (medicines.isEmpty()) return ResponseEntity.ok(Map.of("created", 0));
        Set<DoseKey> logged = new HashSet<>();
        List<Long> allowedIds = new ArrayList<>(medicines.keySet());
        for (int start = 0; start < allowedIds.size(); start += 200) {
            for (IntakeLog log : logRepo.findOwnerLogsForMedicines(
                    allowedIds.subList(start, Math.min(start + 200, allowedIds.size())), firstDate, lastDate)) {
                if (log.getMedication() != null && log.getDate() != null && log.getTime() != null)
                    logged.add(new DoseKey(log.getMedication().getId(), log.getDate(), log.getTime()));
            }
        }

        int created = 0;
        for (MarkDoseRequest req : requests) {
            if (req.getMedicationId() == null || req.getDate() == null || req.getTime() == null) {
                continue;
            }

            Medication med = medicines.get(req.getMedicationId());
            if (med == null) continue;
            User marker = med.getUser();
            if (marker == null || !marker.getId().equals(principal.getUserId())) continue;

            LocalDate date;
            LocalTime time;
            try {
                date = LocalDate.parse(req.getDate());
                time = LocalTime.parse(req.getTime());
            } catch (Exception e) {
                continue;
            }

            final LocalTime scheduledTime = time.withSecond(0).withNano(0);
            if (med.getStartDate() == null || med.getEndDate() == null ||
                    date.isBefore(med.getStartDate()) || date.isAfter(med.getEndDate()) ||
                    med.getTimes() == null || med.getTimes().stream().noneMatch(
                            slot -> slot.getTimeOfDay() != null &&
                                    slot.getTimeOfDay().withSecond(0).withNano(0).equals(scheduledTime)) ||
                    LocalDateTime.of(date, scheduledTime).plusHours(1).isAfter(LocalDateTime.now())) continue;
            time = scheduledTime;

            if (!logged.add(new DoseKey(med.getId(), date, time))) continue;

            IntakeLog log = new IntakeLog();
            log.setMarker(marker);
            log.setMedication(med);
            log.setDate(date);
            log.setTime(time);
            log.setStatus("MISSED");
            log.setScheduledTime(LocalDateTime.of(date, time));
            log.setMissedTime(LocalDateTime.now());
            logRepo.save(log);

            String msg = String.format("Missed %s (%s) scheduled for %s",
                    med.getName(), med.getDosage(), time.toString().substring(0, 5));
            activityService.logActivity(marker, "DOSE_MISSED", msg, "INTAKE_LOG", log.getId());

            created++;
        }

        return ResponseEntity.ok(Map.of("created", created));
    }

    private record DoseKey(Long medicationId, LocalDate date, LocalTime time) {}

    /**
     * Returns adherence statistics for a user over the requested period.
     *
     * @param userId  the user whose stats are calculated
     * @param days    number of days to look back (7, 30, 90, …).
     *                Pass 0 or omit to get all-time stats (bounded to
     *                a 3650-day window to keep queries sane).
     */
    @GetMapping("/adherence/stats/{userId}")
    public ResponseEntity<?> getAdherenceStats(
            @PathVariable Long userId,
            @RequestParam(name = "days", defaultValue = "0") int days,
            @AuthenticationPrincipal UserPrincipal principal) {

        User marker = userRepo.findById(userId).orElse(null);
        if (marker == null) {
            return ResponseEntity.badRequest().body("User not found");
        }
        if (!canAccessUser(marker, principal)) {
            return ResponseEntity.status(HttpStatus.FORBIDDEN).body("Access denied");
        }

        LocalDate today      = LocalDate.now();
        LocalDate weekStart  = today.minusDays(6);
        LocalDate monthStart = today.minusDays(29);

        // Determine the stats window.
        // days == 0  → "All Time"  (use a large but bounded window)
        // days > 0   → exactly that many calendar days back from today
        if (days < 0 || days > 3650) {
            return ResponseEntity.badRequest().body("days must be between 0 and 3650");
        }
        LocalDate statsStart = (days > 0)
                ? today.minusDays(days - 1)   // inclusive: e.g. days=7 → last 7 days
                : scheduledDoseService.earliestScheduledDate(marker, today);

        ScheduledDoseService.Summary summary = scheduledDoseService.summarize(
                marker, statsStart, today, LocalDateTime.now());
        ScheduledDoseService.Summary recentSummary = statsStart.isAfter(monthStart)
                ? scheduledDoseService.summarize(marker, monthStart, today, LocalDateTime.now())
                : summary;

        int missedToday = Optional.ofNullable(recentSummary.daily().get(today))
                .map(ScheduledDoseService.DailyCounts::missed).orElse(0);
        int missedThisWeek = recentSummary.daily().entrySet().stream()
                .filter(e -> !e.getKey().isBefore(weekStart))
                .mapToInt(e -> e.getValue().missed()).sum();
        int missedThisMonth = recentSummary.daily().values().stream()
                .mapToInt(ScheduledDoseService.DailyCounts::missed).sum();

        AdherenceStatsDto stats = new AdherenceStatsDto(
                summary.total(), summary.taken(), summary.missed(), summary.pending(),
                summary.adherencePercentage(), missedToday, missedThisWeek, missedThisMonth,
                summary.mostMissedMedicine(), summary.mostMissedCount()
        );

        return ResponseEntity.ok(stats);
    }

    private boolean canAccessUser(User target, UserPrincipal principal) {
        return caregiverAccess.canView(target, principal, CaregiverAccessService.Permission.ADHERENCE_HISTORY);
    }
}
