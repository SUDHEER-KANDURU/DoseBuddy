package com.example.dosebuddy.controller;

import com.example.dosebuddy.dto.AddMedicationRequest;
import com.example.dosebuddy.model.Medication;
import com.example.dosebuddy.model.MedicationTime;
import com.example.dosebuddy.model.User;
import com.example.dosebuddy.repository.IntakeLogRepository;
import com.example.dosebuddy.repository.MedicationRepository;
import com.example.dosebuddy.repository.MedicationTimeRepository;
import com.example.dosebuddy.repository.UserRepository;
import com.example.dosebuddy.security.UserPrincipal;
import com.example.dosebuddy.service.ActivityService;
import com.example.dosebuddy.service.CaregiverAccessService;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.*;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.interceptor.TransactionAspectSupport;

import java.time.LocalDate;
import java.time.LocalTime;
import java.time.format.DateTimeParseException;
import java.util.ArrayList;
import java.util.List;

@RestController
@RequestMapping("/api/medications")
@CrossOrigin("*")
public class MedicationController {

    private final UserRepository userRepo;
    private final MedicationRepository medRepo;
    private final MedicationTimeRepository timeRepo;
    private final IntakeLogRepository logRepo;
    private final ActivityService activityService;
    private final CaregiverAccessService caregiverAccess;

    public MedicationController(UserRepository userRepo,
                                MedicationRepository medRepo,
                                MedicationTimeRepository timeRepo,
                                IntakeLogRepository logRepo,
                                ActivityService activityService,
                                CaregiverAccessService caregiverAccess) {
        this.userRepo = userRepo;
        this.medRepo = medRepo;
        this.timeRepo = timeRepo;
        this.logRepo = logRepo;
        this.activityService = activityService;
        this.caregiverAccess = caregiverAccess;
    }

    @PostMapping("/add")
    @Transactional
    public ResponseEntity<?> addMedication(@RequestBody AddMedicationRequest req,
                                           @AuthenticationPrincipal UserPrincipal principal) {
        User user = userRepo.findById(principal.getUserId()).orElse(null);
        if (user == null) {
            return ResponseEntity.badRequest().body("User not found");
        }

        if (req.getName() == null || req.getName().isBlank() ||
                req.getDosage() == null || req.getDosage().isBlank() ||
                req.getTimes() == null || req.getTimes().isEmpty()) {
            return ResponseEntity.badRequest().body("Name, dosage and at least one time are required");
        }
        LocalDate startDate;
        LocalDate endDate;
        List<LocalTime> parsedTimes = new ArrayList<>();
        try {
            startDate = LocalDate.parse(req.getStartDate());
            endDate = LocalDate.parse(req.getEndDate());
            for (String value : req.getTimes()) parsedTimes.add(LocalTime.parse(value));
        } catch (RuntimeException invalid) {
            return ResponseEntity.badRequest().body("Invalid medication date or time");
        }
        if (endDate.isBefore(startDate) || parsedTimes.size() != parsedTimes.stream().distinct().count()) {
            return ResponseEntity.badRequest().body("Invalid course or duplicate times");
        }

        Medication med = new Medication();
        med.setUser(user);
        med.setName(req.getName().trim());
        med.setDosage(req.getDosage().trim());
        med.setInstructions(req.getInstructions());
        med.setStartDate(startDate);
        med.setEndDate(endDate);

        med = medRepo.save(med);

        List<MedicationTime> timeList = new ArrayList<>();
        for (LocalTime parsedTime : parsedTimes) {
            MedicationTime time = new MedicationTime();
            time.setMedication(med);
            time.setTimeOfDay(parsedTime);
            timeList.add(timeRepo.save(time));
        }

        med.setTimes(timeList);
        
        String activityMessage = String.format("Added new medication: %s (%s)", med.getName(), med.getDosage());
        activityService.logActivity(user, "MEDICINE_ADDED", activityMessage, "MEDICATION", med.getId());
        
        return ResponseEntity.ok("Medication added");
    }

    @GetMapping("/today/{userId}")
    public ResponseEntity<?> getToday(@PathVariable Long userId,
                                      @RequestParam("date") String date,
                                      @AuthenticationPrincipal UserPrincipal principal) {
        User user = userRepo.findById(userId).orElse(null);
        if (user == null) {
            return ResponseEntity.badRequest().body("User not found");
        }
        if (!canAccessUser(user, principal)) {
            return ResponseEntity.status(HttpStatus.FORBIDDEN).body("Access denied");
        }

        LocalDate targetDate;
        try {
            targetDate = LocalDate.parse(date);
        } catch (DateTimeParseException e) {
            return ResponseEntity.badRequest().body("Invalid date; use YYYY-MM-DD");
        }

        List<Medication> meds = medRepo.findScheduledInRange(user, targetDate, targetDate);

        return ResponseEntity.ok(meds);
    }

    @GetMapping("/today-by-email/{email}")
    public ResponseEntity<?> getTodayByEmail(@PathVariable String email,
                                             @RequestParam("date") String date,
                                             @AuthenticationPrincipal UserPrincipal principal) {
        User user = userRepo.findByEmail(email.toLowerCase()).orElse(null);
        if (user == null) {
            return ResponseEntity.badRequest().body("Patient not found");
        }
        if (!canAccessUser(user, principal)) {
            return ResponseEntity.status(HttpStatus.FORBIDDEN).body("Access denied");
        }

        LocalDate targetDate;
        try {
            targetDate = LocalDate.parse(date);
        } catch (DateTimeParseException e) {
            return ResponseEntity.badRequest().body("Invalid date; use YYYY-MM-DD");
        }

        List<Medication> meds = medRepo.findScheduledInRange(user, targetDate, targetDate);

        return ResponseEntity.ok(meds);
    }

    @DeleteMapping("/{id}")
    @Transactional
    public ResponseEntity<?> deleteMedication(@PathVariable Long id,
                                              @AuthenticationPrincipal UserPrincipal principal) {
        Medication med = medRepo.findById(id).orElse(null);
        if (med == null) {
            return ResponseEntity.notFound().build();
        }
        if (med.getUser() == null || !med.getUser().getId().equals(principal.getUserId())) {
            return ResponseEntity.status(HttpStatus.FORBIDDEN).body("Access denied");
        }

        User user = med.getUser();
        String medName = med.getName();
        String medDosage = med.getDosage();

        try {

            logRepo.deleteByMedicationId(id);


            timeRepo.deleteByMedicationId(id);


            medRepo.deleteById(id);


            String activityMessage = String.format("Removed medication: %s (%s)", medName, medDosage);
            activityService.logActivity(user, "MEDICINE_DELETED", activityMessage, "MEDICATION", id);
            return ResponseEntity.noContent().build();
        } catch (Exception e) {
            TransactionAspectSupport.currentTransactionStatus().setRollbackOnly();
            return ResponseEntity.status(500).body("Error deleting medicine");
        }
    }

    private boolean canAccessUser(User target, UserPrincipal principal) {
        return caregiverAccess.canView(target, principal, CaregiverAccessService.Permission.MEDICATION_SCHEDULE);
    }
}
